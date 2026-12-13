# Independent review request: isolated recording failure

**Review only. No fault-enabled workflow is published or active on this branch.** The only changed files are this document and the inert text patch. A separate affirmative independent review of this exact patch is required before any fault activation or execution. The review does not approve a protected deployment.

Target repository `chau-hm/vcs-release-rehearsal-c` / ID `1493477695`, owner `26915666`, environment `30493041118`. The accepted writer is the immutable [source workflow](https://github.com/chau-hm/vcs-release-rehearsal-c/blob/57ec14def2e2e73bd89b7b433bf8dfd58d7cc0d2/.github/workflows/release-single.yml#L208-L235) at source `57ec14def2e2e73bd89b7b433bf8dfd58d7cc0d2`, workflow blob `a527519a3fd506ef19d580aa8935144dae3b3c71`. The historical-reader correction at main `dc8fd4fc5d7bedde6d71065db469d33bd90a9d58` preserves that writer. The complete proposed patch changes exactly this command:

```diff
--- a/.github/workflows/release-single.yml
+++ b/.github/workflows/release-single.yml
@@ -224,7 +224,7 @@
         env:
           GH_TOKEN: ${{ github.token }}
           APPROVAL: ${{ steps.recheck.outputs.approval }}
-        run: node scripts/release-single.mjs record
+        run: exit 42
 
   result:
     needs: [deploy]
```

The exact patch file SHA-256 is `ee7ae4af4e137e50c50daf2cf80a1f65b8608ad14dae9ccd6e5a55bf1247169e`. It has been locally checked against the accepted writer and actionlint; neither check constitutes independent approval. Recheck the actual current workflow, one-line diff, repository/owner/environment guard, scope, resource budget, and no-competing-writer state before any future activation.

## Intended bounded experiment

The current authenticated predecessor is C deployment `8511801686`, Release `480341898`, source `57ec14def2e2e73bd89b7b433bf8dfd58d7cc0d2`. Select currently eligible retained B, whose payload differs. Keep exact package verification, predecessor revalidation, protected approval, live Pages success, and public sampling. The owner must personally **APPROVE AND DEPLOY** the fault test. Pages and public verification are expected to succeed, then only the recording command exits 42. Capture actual operation, public samples, approval, job, parent and final status; binding should be absent. Any different or ambiguous result stops further publication pending investigation.

## Isolation, recovery and cleanup

Only the isolated repository may be changed. After the fault, disable the single writer, preserve all evidence, and restore the verified normal workflow by a forward commit and ordinary CI; verify the fault command is gone. Show that ordinary publication and rollback remain blocked by the incident. Using the existing explicit recovery schema, authenticate the actual terminal operation and public B, then select eligible C and request fresh owner **APPROVE AND DEPLOY**. Revalidate after approval and authenticate the new completed C association. Keep the failed original deployment and parent outcomes truthful. Stop if any binding, operation, public evidence, target eligibility, canonical source or approval is inconsistent. Leave both writers disabled at closure.

The experiment has an external review gate; no acceptance is inferred from this packet. Reject a generic fault flag, altered permissions, bypass of package or approval checks, status replay, or a recovery that fabricates evidence. Report whether the exact patch, failure boundary, containment, reversion and explicit recovery are independently accepted, or identify required changes.
