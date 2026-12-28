#!/bin/sh
# The memory bridge refuses an oversize final PDF with exit 21, so the child must
# map any step's exit 21 to the same sentinel. This stub stands in for that step.
exit 21
