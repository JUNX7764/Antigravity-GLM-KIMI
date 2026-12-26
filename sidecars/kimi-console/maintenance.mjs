// One request per process. A slow project must not queue unrelated work behind
// Git, a recursive size scan, or a busy system trash service.
import { manage } from './team-api.mjs';
import { storageSummary, cleanDetails } from './storage.mjs';

const handlers = { manage, storageSummary, cleanDetails };
process.once('message', ({ type, params }) => {
  try {
    if (!Object.hasOwn(handlers, type)) throw Error('未知操作');
    process.send(handlers[type](params));
  } catch (error) {
    process.send({ ok: false, error: error.message });
  } finally {
    process.disconnect();
  }
});
