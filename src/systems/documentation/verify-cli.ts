import { verifyDocumentationIndex } from './doc-verifier.ts';

const result = await verifyDocumentationIndex(process.cwd());
console.log(JSON.stringify(result, null, 2));
if (!result.valid) {
  process.exitCode = 1;
}
