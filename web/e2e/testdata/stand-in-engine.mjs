// A stand-in for the engine in the e2e helpers' unit tests: it logs the two `listening` events the
// engine logs, then behaves as its first argument says.
//   clean      exits 0 on SIGTERM, as the engine does
//   crash      kills itself with SIGSEGV right after listening
//   stubborn   ignores SIGTERM
//   noisy      writes a line that is not JSON before listening, then behaves as clean
//   early      exits 3 before listening
const mode = process.argv[2];
const log = (event) => process.stderr.write(`${JSON.stringify(event)}\n`);

if (mode === "early") process.exit(3);
if (mode === "noisy") process.stderr.write("not a log event\n");
process.on("SIGTERM", () => {
  if (mode !== "stubborn") process.exit(0);
});
log({ event: "listening", transport: "tcp", port: 41001 });
log({ event: "listening", transport: "websocket", port: 41002 });
if (mode === "crash") setTimeout(() => process.kill(process.pid, "SIGSEGV"), 50);
setInterval(() => {}, 1000);
