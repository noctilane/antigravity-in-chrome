import { Duplex } from 'node:stream';

export function createDuplexPair() {
  let sideA;
  let sideB;

  sideA = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      if (!sideB.destroyed) sideB.push(chunk);
      cb();
    },
    final(cb) {
      if (!sideB.destroyed) sideB.push(null);
      cb();
    },
    destroy(err, cb) {
      if (sideB && !sideB.destroyed) sideB.destroy();
      cb(err);
    },
  });

  sideB = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      if (!sideA.destroyed) sideA.push(chunk);
      cb();
    },
    final(cb) {
      if (!sideA.destroyed) sideA.push(null);
      cb();
    },
    destroy(err, cb) {
      if (sideA && !sideA.destroyed) sideA.destroy();
      cb(err);
    },
  });

  for (const s of [sideA, sideB]) {
    s.setNoDelay = () => {};
    s.setTimeout = () => s;
    s.remoteAddress = '127.0.0.1';
  }

  return [sideA, sideB];
}

export function createInProcessConnector(getServer) {
  return () => {
    const server = typeof getServer === 'function' ? getServer() : getServer;
    if (!server) throw new Error('In-process server not started');
    const [clientSide, serverSide] = createDuplexPair();
    queueMicrotask(() => server.emit('connection', serverSide));
    return clientSide;
  };
}
