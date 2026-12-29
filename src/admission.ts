import type { ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { admitRequest, type AdmitOptions, type NodeRequest, type NodeResponse } from 'node-http-refusal';

/** The connections that ended with a request that wasn't admitted. */
const ended = new WeakSet<Socket>();

/**
 * `admitRequest`, but never settled either for a request that was behind
 * another on a connection already closed when the host handed it over:
 * `admitRequest` resolves for that one. One that was in its turn, and whose
 * client left meanwhile, still resolves.
 */
export function admit(req: NodeRequest, res: NodeResponse, options: AdmitOptions<NodeRequest>): Promise<Buffer | true | undefined> {
  if (req.httpVersionMajor === 2) return admitRequest(req, res, options);
  const socket = req.socket as Socket;
  // Node gives a response the socket when its turn comes. One read just after a refusal was written gets it too, already closed.
  const wasBehind = (res as ServerResponse).socket === null || ended.has(socket);
  if (socket.destroyed && wasBehind) return new Promise(() => {});
  const admission = admitRequest(req, res, options);
  admission.then(
    (admitted) => {
      if (admitted === undefined) ended.add(socket);
    },
    () => ended.add(socket),
  );
  return admission;
}
