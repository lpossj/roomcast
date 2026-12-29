export function withTimeout(promise, ms, text, signal) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(text);
      error.roomcastTimeout = true;
      reject(error);
    }, ms);
  });
  const result = Promise.race([promise, deadline]);
  return waitForRoomOperation(result, signal).finally(() => clearTimeout(timer));
}

export function waitForRoomOperation(task, signal) {
  if (!signal) return Promise.resolve(task);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    const settle = (callback, value) => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) reject(signal.reason);
      else callback(value);
    };
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(task).then(value => settle(resolve, value), error => settle(reject, error));
    if (signal.aborted) abort();
  });
}
