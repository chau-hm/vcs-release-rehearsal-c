# Release rehearsal fixture

This public repository prepares synthetic release evidence for independent review. The application consists of one committed marker and five static output files. Change `fixture/marker.txt` using exactly SEED, A, or B followed by one newline. The marker feeds the build and the independent browser check. Normal CI runs on pushes to main, retains a candidate for 30 days, and retrieves it by the upload action's artifact ID.

Use Node 24, run `npm ci --ignore-scripts`, then `npm test`, `npm run lint`, and `npm run build`. The qualification and reader loading checks use `node --test tests/qualification-loading.test.mjs`. The producer uses a clean Chromium session against the prebuilt artifact. Its browser and history receipts identify synthetic inputs.

The release implementation is adapted from chau-hm's View Camera Simulator, PR #437, commit `d868d48de07eecd265e7ee64f44e1f1f74ca05fb`. Production history and simulator assets are outside the export. The source tree at that commit contains no project-level license file. The operators can review file and blob provenance in the accompanying R1 export manifest. [Source revision](https://github.com/chau-hm/view-camera-simulator/tree/d868d48de07eecd265e7ee64f44e1f1f74ca05fb)

The independently enrolled profiles in `scripts/rehearsal-enrollment.json` describe committed source operands. Review the scripts and the two source tuples before using this repository for publication. R1's prepared writer definitions live under `rehearsal/dormant/`. Their registered counterparts have empty permissions and permanently skipped jobs. Future SEED qualification, retention and deployment require separate R2 authorization, reviewed exact pins and github-pages approval.
