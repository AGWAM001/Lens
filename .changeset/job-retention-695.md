---
'lens': patch
---

Finished background jobs no longer accumulate in Redis forever (#695). Every BullMQ queue in `src/jobs/` is now created with the shared `DEFAULT_JOB_OPTIONS` (`src/jobs/jobOptions.ts`): one pinned attempt as before, plus `removeOnComplete: { count: 100 }` and `removeOnFail: { count: 100 }`, so each queue keeps only its most recent 100 completed and 100 failed jobs for inspection. Job behaviour and schedules are unchanged. A guard test reads every file in `src/jobs/` and fails if a queue is created without bounded finished-job retention.
