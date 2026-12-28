# PDF viewer

`viewer.ts` loads `host.ts` when a PDF comes into view. `boot.js` and `reader.ts` run only in the sandbox.
A print request waits for the document to open, including a password prompt (#1172).
The CSP hash of `boot.js` also lives in the demo README and the server's default policy.
See [embedding](../../../../docs/embedding.md#inline-pdf).

The reader measures pinch zoom from the first two contacts (#1190). The desktop test
dispatches touch events inside the sandbox to cover small steps and lift.
