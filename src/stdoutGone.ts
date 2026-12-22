// The stdio server's end of its output pipe (mcpServer.ts). A session ending kills the supervisor and this
// process in no fixed order, so an answer still being written can find the reader gone: that is the session
// leaving, counted as an occurrence. Any other write failure is an error. Without a listener, either is an
// uncaught exception.
export function watchStdout(out: NodeJS.EventEmitter, exit: (code: number) => void): void {
  let gone = false;
  out.on('error', (e: NodeJS.ErrnoException) => {
    if (gone) return;
    gone = true;
    if (e.code === 'EPIPE' || e.code === 'ERR_STREAM_DESTROYED') {
      console.warn(`[data-mcp] the server's reader closed its pipe (${e.code}); shutting down`);
      return exit(0);
    }
    console.error(`[data-mcp] writing an answer failed: ${e.message}`);
    exit(1);
  });
}
