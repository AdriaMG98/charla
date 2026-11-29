// Fails early, with a clear message, on Node < 22: charla uses the WebSocket client built into Node 22.
// Imported first by charla.mjs, and run directly by `npm test`, `npm run demo` and demo/demo.sh.
const major = Number(process.versions.node.split('.')[0]);
if (!(major >= 22)) {
  process.stderr.write(`charla needs Node 22 or later (this is ${process.version}).\n`);
  process.exit(1);
}
