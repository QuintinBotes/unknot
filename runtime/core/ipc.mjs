// IPC helpers for forked workers.

/** Send `message` to the parent and resolve once it is flushed, so a following disconnect cannot drop it (#422). */
export const sendAll = (message) => new Promise((resolve, reject) => process.send(message, (err) => (err ? reject(err) : resolve())));
