
## Model evals burn the shared Workers AI quota
- The account is on Workers Free (10k neurons/day), shared by the live demo. A multi-model eval used it all and silenced the live demo for the rest of the day.
- Rule: before any eval, check the plan and estimate neurons (chats × models × ~500). Run one model first, and never run an eval on a day the client is testing.
- Kill filters: never match a string that also appears in your own shell's command line (`-match 'eval-'` killed the runner itself).
