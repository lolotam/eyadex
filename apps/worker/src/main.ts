import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createDatabase, createDispatcherOutbox } from "@eyadex/db";
import { systemUuidV7 } from "@eyadex/ids";
import { createLogger } from "@eyadex/observability";
import { SecretSealer } from "@eyadex/secrets";

import { branchDeactivatedHandler } from "./branch-invitations/handle-branch-deactivated.ts";
import { BRANCH_DEACTIVATED } from "./branch-invitations/domain/branch-event.ts";
import { PgOrphanInvitationCanceller } from "./branch-invitations/persistence/pg-orphan-invitation-canceller.ts";
import { expiryReminderDispatcher } from "./expiry-reminder/handle-expiry-reminder.ts";
import { EXPIRY_REMINDER } from "./expiry-reminder/domain/reminder-rules.ts";
import {
  PgDueClinicFinder,
  PgReminderLedger,
  PgReminderStateReader,
} from "./expiry-reminder/persistence/pg-reminder-store.ts";
import { ExpiryReminderScanner } from "./expiry-reminder/scan-expiry-reminders.ts";
import { RetentionPurgeJob } from "./retention/purge-expired-rows.ts";
import { invitationDispatcher } from "./invitation-mail/dispatch-invitation.ts";
import { addressOf } from "./invitation-mail/domain/mail-address.ts";
import { ADMIN_INVITED, USER_INVITED } from "./invitation-mail/domain/invitation-event.ts";
import { decideFallback } from "./invitation-mail/domain/fallback-decision.ts";
import { FallbackMailSender } from "./invitation-mail/mail/fallback-mail-sender.ts";
import { ResendMailSender } from "./invitation-mail/mail/resend-mail-sender.ts";
import { createSmtpTransport, SmtpMailSender } from "./invitation-mail/mail/smtp-mail-sender.ts";
import { PgInvitationStateReader } from "./invitation-mail/persistence/pg-invitation-state-reader.ts";
import { MAIL_PROVIDER_TEST_REQUESTED } from "./mail-provider-test/domain/test-event.ts";
import { mailProviderTestHandler } from "./mail-provider-test/handle-test-requested.ts";
import { RealClinicSenderFactory } from "./mail-provider-test/mail/clinic-sender-factory.ts";
import { PgProviderTestStore } from "./mail-provider-test/persistence/pg-provider-test-store.ts";
import { TEAM_INVITED } from "./platform-invite-mail/domain/team-invite.ts";
import { teamInviteDispatcher } from "./platform-invite-mail/handle-team-invited.ts";
import { PgTeamInviteStateReader } from "./platform-invite-mail/pg-team-invite-state.ts";
import { PATIENT_NOTIFICATION_REQUESTED } from "./patient-notifications/domain/notification-event.ts";
import { PgInvoiceLinks } from "./patient-notifications/persistence/pg-invoice-links.ts";
import { PgNotificationStore } from "./patient-notifications/persistence/pg-notification-store.ts";
import {
  PgReminderClinicFinder,
  PgReminderQueue,
} from "./patient-notifications/persistence/pg-reminder-queue.ts";
import { AppointmentReminderScanner } from "./patient-notifications/scan-appointment-reminders.ts";
import { notificationDispatcher } from "./patient-notifications/send-notification.ts";
import { MetaGraphSender } from "./patient-notifications/whatsapp/meta-graph-sender.ts";
import { EvolutionWhatsappSender } from "./patient-notifications/whatsapp/evolution-whatsapp-sender.ts";
import { NamedPlatformSender, platformSenderName } from "./shared/named-platform-sender.ts";
import { routeEvents } from "./shared/event-router.ts";
import { medicalCipher, readConfig } from "./shared/config.ts";
import { WORKER_LOG_EVENTS } from "./shared/log-events.ts";
import { OutboxPoller } from "./shared/outbox-poller.ts";
import { startWorker } from "./shared/start-worker.ts";
import {
  EXTENDED_SHUTDOWN_TIMEOUT_MS,
  EXTENDED_SHUTDOWN_WATCHDOG_MS,
  SHUTDOWN_TIMEOUT_MS,
  SHUTDOWN_WATCHDOG_MS,
  type WorkerShutdown,
} from "./shared/worker-shutdown.ts";
import { createFinanceExports } from "./finance-exports/finance-exports.ts";
import { createInvoicePdfRuntime } from "./invoice-pdfs/invoice-pdfs.ts";
import { createWorker, createWorkerOwnership, isMainEntry } from "./worker.ts";

export interface BootWorkerOptions {
  /** `true` في الإنتاج: تصريف ناقص أو تقاعد بيقفل العملية بـ `1`؛ الاختبارات بتفتحه `false`. */
  readonly useProcessExit?: boolean;
  readonly exit?: (code: 0 | 1) => void;
  /** المنفذ اللي العامل بيسمع عليه؛ الافتراضي `WORKER_PORT` من البيئة. */
  readonly port?: number;
}

/**
 * بيقلع العامل كله (ADR-0043 §5) بملكية تدريجية: كل مقبض بيتسجّل من اللحظة اللي بيفتح فيها،
 * وإشراف الوقوف ومستمعي الإشارات بيتركّبوا قبل أول انتظار، فإخفاق الإقلاع في أي مرحلة ما
 * بيسرّبش pool والخطأ الأساسي بيرجع كما هو.
 *
 * @param env بيئة العامل
 * @param options سياسة الخروج والمنفذ
 * @returns تطبيق العامل وهو سامع، و`close()` بتاعه بيبدأ الوقوف المرتّب
 */
export async function bootWorker(
  env: NodeJS.ProcessEnv,
  options: BootWorkerOptions = {},
): Promise<NestFastifyApplication> {
  // Read before anything is opened: a malformed setting stops the process with nothing to release.
  const config = readConfig(env);
  const logger = createLogger(config.LOG_LEVEL, { events: WORKER_LOG_EVENTS });
  const port = options.port ?? config.WORKER_PORT;
  const ownership = createWorkerOwnership();
  let worker: NestFastifyApplication | undefined;
  let shutdown: WorkerShutdown | undefined;

  try {
    const ids = systemUuidV7();
    const { DATABASE_URL, PLATFORM_DATABASE_URL, DISPATCHER_DATABASE_URL } = config;
    const appRole = { role: "eyadex_app", ids } as const;
    // Both pools are lazy: nothing connects until the first claim, so boot never needs the database.
    const app = createDatabase({ ...appRole, url: DATABASE_URL, transactionTimeoutMs: 30_000 });
    const outbox = createDispatcherOutbox({ url: DISPATCHER_DATABASE_URL });
    // ADR-0020: clinics + platform_settings for the expiry scan, platform_accounts for team links.
    const platform = createDatabase({ url: PLATFORM_DATABASE_URL, role: "eyadex_platform", ids });
    // Its own pool for the sender name: a send runs inside the invitation's (app) or the team row's
    // (platform) transaction, and a pool refuses a second transaction nested in its first.
    const settings = createDatabase({ ...appRole, url: DATABASE_URL, maxConnections: 1 });
    ownership.keep(app, outbox, platform, settings);
    const clock = { now: () => new Date() };
    const resend = new ResendMailSender({ apiKey: config.RESEND_API_KEY, from: config.MAIL_FROM });
    // ADR-0014: the SMTP fallback exists only when all four SMTP_* keys are set.
    const smtp = config.SMTP
      ? new SmtpMailSender(createSmtpTransport(config.SMTP), config.MAIL_FROM)
      : null;
    if (smtp !== null) ownership.keep(smtp);
    // Story 26: platform mail carries the sender name the platform team chose (ADR-0020).
    const mail = new NamedPlatformSender(
      smtp ? new FallbackMailSender(resend, smtp, decideFallback) : resend,
      addressOf(config.MAIL_FROM),
      platformSenderName(settings),
    );
    const providerSealer = new SecretSealer(config.MAIL_PROVIDER_SEAL_KEY);
    const clinicSenders = new RealClinicSenderFactory();
    const clinicMail = {
      sealer: providerSealer,
      senders: clinicSenders,
      platformFrom: config.MAIL_FROM,
    };
    const mailInvitation = invitationDispatcher({
      sealer: new SecretSealer(config.OUTBOX_SEAL_KEY),
      invitations: new PgInvitationStateReader(app, ids),
      mail,
      // ADR-0014 7c-2b: staff invitations go through a verified, healthy clinic provider.
      clinicMail,
      clock,
      appUrl: config.APP_URL,
      logger,
    });
    // One poller, one type → handler map: a type with no handler is never claimed (ADR-0013 §12).
    const route = routeEvents({
      [ADMIN_INVITED]: mailInvitation,
      [USER_INVITED]: mailInvitation,
      [MAIL_PROVIDER_TEST_REQUESTED]: mailProviderTestHandler({
        sealer: providerSealer,
        store: new PgProviderTestStore(app),
        senders: clinicSenders,
        clock,
        logger,
      }),
      [EXPIRY_REMINDER]: expiryReminderDispatcher({
        state: new PgReminderStateReader(app),
        mail,
        clock,
        logger,
      }),
      [TEAM_INVITED]: teamInviteDispatcher({
        sealer: new SecretSealer(config.OUTBOX_SEAL_KEY),
        accounts: new PgTeamInviteStateReader(platform),
        mail,
        clock,
        platformUrl: config.PLATFORM_URL,
        logger,
      }),
      // Spec §3.3: patient emails try the clinic's primary, then its fallback, then the platform (N-3).
      // Spec §7.1: WhatsApp rows go through the clinic's Evolution instance, or are skipped without it.
      [PATIENT_NOTIFICATION_REQUESTED]: notificationDispatcher({
        store: new PgNotificationStore(app, ids),
        invoiceLinks: {
          store: new PgInvoiceLinks(app, ids),
          sealer:
            config.INVOICE_LINK_SEAL_KEY === undefined
              ? null
              : new SecretSealer(config.INVOICE_LINK_SEAL_KEY),
          appUrl: config.APP_URL,
        },
        clinicMail,
        platform: mail,
        meta: new MetaGraphSender(),
        whatsappSealer: providerSealer,
        whatsapp: config.EVOLUTION ? new EvolutionWhatsappSender(config.EVOLUTION) : null,
        cipher: medicalCipher(env),
        clock,
        logger,
      }),
      [BRANCH_DEACTIVATED]: branchDeactivatedHandler({
        canceller: new PgOrphanInvitationCanceller(app, ids),
        clock,
        logger,
      }),
    });
    const poller = new OutboxPoller({
      outbox,
      types: route.types,
      handle: route.handle,
      now: clock.now,
      intervalMs: config.OUTBOX_POLL_INTERVAL_MS,
      logger,
    });
    // PRD §4.9: the daily reminder job; once per clinic per expiry date by the 0038 ledger.
    const scanner = new ExpiryReminderScanner({
      finder: new PgDueClinicFinder(platform),
      ledger: new PgReminderLedger(app, ids),
      clock,
      logger,
      intervalMs: config.EXPIRY_SCAN_INTERVAL_MS,
    });
    // Spec §3.2: the appointment reminders; once per appointment start by the 0056 ledger.
    const reminders = new AppointmentReminderScanner({
      finder: new PgReminderClinicFinder(platform),
      queue: new PgReminderQueue(app, ids),
      clock,
      logger,
      intervalMs: config.REMINDER_SCAN_INTERVAL_MS,
    });
    // ADR-0022: the retention purge, on the dispatcher pool — the only role the API never signs in as.
    const retention = new RetentionPurgeJob({
      purger: outbox,
      logger,
      intervalMs: config.RETENTION_PURGE_INTERVAL_MS,
    });
    ownership.keep(poller, scanner, reminders, retention);
    const exportsRuntime = createFinanceExports({
      env,
      app,
      platform,
      outbox,
      ids,
      logger,
      clock,
      intervalMs: config.OUTBOX_POLL_INTERVAL_MS,
    });
    if (exportsRuntime !== null) ownership.keep(exportsRuntime);
    // Disabled means absent (ADR-0043 §1): no pool, client, renderer, probe, timer or readiness entry.
    const pdf = createInvoicePdfRuntime({
      env,
      databaseUrls: {
        app: DATABASE_URL,
        platform: PLATFORM_DATABASE_URL,
        dispatcher: DISPATCHER_DATABASE_URL,
      },
      platform,
      outbox,
      ids,
      logger,
      monotonicNow: () => performance.now(),
      wallNow: () => Date.now(),
      // Told out of the poller's own callback: the supervisor drains, the callback never waits.
      onRetired: () => shutdown?.retire(),
    });
    if (pdf !== null) ownership.keep(pdf);
    // ADR-0043 §5: an enabled runtime adds its render and cleanup to the drain, so both budgets grow.
    shutdown = ownership.supervise({
      logger,
      policy: {
        drainMs: pdf === null ? SHUTDOWN_TIMEOUT_MS : EXTENDED_SHUTDOWN_TIMEOUT_MS,
        watchdogMs: pdf === null ? SHUTDOWN_WATCHDOG_MS : EXTENDED_SHUTDOWN_WATCHDOG_MS,
        useProcessExit: options.useProcessExit ?? true,
        exit: options.exit ?? ((code: 0 | 1) => process.exit(code)),
      },
      application: () => worker,
    });
    worker = await createWorker(
      {
        shutdown,
        readiness: {
          app: () => app.ping(),
          dispatcher: () => outbox.ping(),
          platform: () => platform.ping(),
          ...(pdf === null ? {} : { invoicePdf: pdf.readiness }),
        },
      },
      logger,
    );
    await startWorker({
      shutdown,
      logger,
      runtime: pdf,
      exportsRuntime,
      listen: () => worker?.listen({ host: config.WORKER_HOST, port }) ?? Promise.resolve(),
      loops: [poller, scanner, reminders, retention],
    });
    return worker;
  } catch (error) {
    // Before the supervisor existed only the release is left to run; after it, the same drain does it.
    if (shutdown === undefined) await ownership.release().catch(() => undefined);
    else {
      shutdown.startupSettled();
      await shutdown.request("startup").catch(() => undefined);
    }
    throw error;
  }
}

if (isMainEntry(import.meta.url)) {
  const logger = createLogger("info", { events: WORKER_LOG_EVENTS });
  bootWorker(process.env).catch((error: unknown) => {
    // Only the sanitised diagnostic is logged — the error's message can carry an environment value.
    logger.fatal({ err: error }, "worker failed to start");
    process.exit(1);
  });
}
