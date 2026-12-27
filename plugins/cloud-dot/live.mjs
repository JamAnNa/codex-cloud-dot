import { publicProgress } from './progress.mjs';
import { turnActions } from './actions.mjs';
import { withoutImages } from './media.mjs';

// Only a visible final response goes in the answer buffer. Public progress
// has its own projection, separate from tool output and approval requests.
export function visibleAnswer(item) {
  return item?.type === 'agentMessage' && !item.hidden && item.visible !== false &&
    (item.phase == null || item.phase === 'final_answer') && !item.delivery &&
    !item.moderation?.moderated && (!item.moderation?.display || item.moderation.display.mode === 'show');
}

// One observer per selected conversation. UI packets contain no server RPCs.
export function liveFeed({ threadId, emit, safeText, ownInput, ownTurn, historyIds = [], progress = false, initial }) {
  let turn, timer, closed = false;
  const seen = new Set(historyIds);

  function reset(id) {
    clearTimeout(timer);
    timer = null;
    const log = progress ? (initial?.turnId === id ? initial.log : publicProgress(safeText)) : null;
    initial = null;
    turn = { id, stage: 'thinking', raw: '', sent: '', tools: new Map(), media: [], dirty: true,
      log, changed: Boolean(log) };
  }

  function flush() {
    timer = null;
    if (closed || !turn) return;
    // Always sanitize the whole accumulated string, even if a secret or a URL
    // spans multiple model tokens. Send only the changed suffix.
    let text = safeText(withoutImages(turn.raw)).slice(0, 9500).replace(/[\uD800-\uDBFF]$/, '');
    // Escaped control characters can cost six bytes each in the wire envelope.
    if (Buffer.byteLength(JSON.stringify(text)) > 34000) text = text.slice(0, 5500).replace(/[\uD800-\uDBFF]$/, '');
    const offset = text.startsWith(turn.sent) ? turn.sent.length : 0;
    if (text === turn.sent && turn.stage === turn.last && !turn.dirty && !turn.changed) return;
    const actions = turn.dirty ? turnActions([...turn.tools.values()], safeText) : undefined;
    const progress = turn.changed ? turn.log.snapshot() : undefined;
    emit({ type:'live', turnId:turn.id, stage:turn.stage, offset, delta:text.slice(offset), actions, progress });
    turn.changed = false;
    turn.sent = text;
    turn.dirty = false;
    turn.last = turn.stage;
  }

  function schedule() {
    // Keep a large token burst well below the relay's frame budget. No debounce
    // on the trailing edge: continuous output must still update the phone.
    if (!timer) timer = setTimeout(flush, 55);
  }

  function receive({ method, params, id }) {
    if (closed || id !== undefined || params?.threadId !== threadId) return;
    const turnId = params.turnId || params.turn?.id;
    if (method === 'thread/status/changed') {
      if (!turn || params.status?.type !== 'active') return;
      if (params.status.activeFlags?.includes('waitingOnApproval')) turn.stage = 'approval';
      else if (turn.stage === 'approval') turn.stage = 'working';
      schedule();
      return;
    }
    if (!turnId) return;
    if (method === 'turn/started' && params.turn?.status === 'inProgress') {
      if (turnId !== turn?.id) reset(turnId);
      schedule();
      return;
    }
    // Resuming a running thread can start with a partial item, without turn/started.
    if (!turn && method === 'item/started') reset(turnId);
    if (!turn || turn.id !== turnId) return;

    if (method === 'turn/completed') {
      clearTimeout(timer);
      timer = null;
      const finished = turn;
      turn = null;
      if (!ownTurn(turnId)) {
        const items = [...finished.tools.values(), ...finished.media];
        if (finished.final) items.push(finished.final);
        emit({ type:'desktop_end', turnId, turn:{ id:turnId, status:params.turn.status, items },
          progress:finished.log?.snapshot() });
      }
      return;
    }
    if (method === 'turn/plan/updated') {
      if (turn.log?.plan(params)) turn.changed = true;
      else return;
    } else if (turn.log?.delta(method, params)) {
      turn.changed = true;
    } else if (method === 'item/agentMessage/delta') {
      if (!turn.item || turn.item !== params.itemId || typeof params.delta !== 'string') return;
      turn.raw = (turn.raw + params.delta).slice(0, 12000);
      turn.stage = 'writing';
    } else if (method === 'item/fileChange/patchUpdated') {
      const file = turn.tools.get(params.itemId);
      if (file?.type !== 'fileChange' || !Array.isArray(params.changes)) return;
      turn.tools.set(file.id, { ...file, changes:params.changes });
      turn.dirty = true;
    } else if (method === 'item/started' || method === 'item/completed') {
      const { item } = params;
      if (!item?.id) return;
      const started = method === 'item/started';
      if (turn.log?.item(item, started)) turn.changed = true;
      if (item.type === 'userMessage') {
        if (started || seen.has(item.id) || item.hidden || item.visible === false || item.delivery ||
            item.moderation?.moderated || (item.moderation?.display && item.moderation.display.mode !== 'show')) return;
        seen.add(item.id);
        if (seen.size > 256) seen.delete(seen.values().next().value);
        turn.log?.resetInput();
        turn.raw = '';
        turn.final = turn.item = null;
        turn.stage = 'thinking';
        if (!ownInput(item.clientId)) emit({ type:'desktop_input', turnId, item });
      } else if (item.type === 'agentMessage') {
        const visible = visibleAnswer(item);
        turn.item = visible && started ? item.id : null;
        turn.raw = visible && typeof item.text === 'string' ? item.text.slice(0, 12000) : '';
        turn.stage = visible ? (started ? 'writing' : 'finishing') : 'working';
        turn.final = visible && !started ? item : null;
      } else if (['commandExecution','fileChange'].includes(item.type)) {
        const { id, type, status, command, cwd, changes, source, environmentId, fileEnvironment,
          delivery, hidden, visible, moderation } = item;
        turn.tools.set(id, { id, type, command, cwd, changes, source, environmentId, fileEnvironment,
          delivery, hidden, visible, moderation, status: started ? 'inProgress' : status });
        turn.dirty = true;
        turn.stage = started ? (type === 'fileChange' ? 'files' : 'command') : 'working';
      } else if (item.type === 'reasoning') {
        turn.stage = 'thinking';
      } else {
        if (!started && ['imageGeneration','imageView'].includes(item.type)) turn.media.push(item);
        turn.stage = 'working';
      }
    } else return;
    schedule();
  }

  if (progress && initial?.turnId) {
    reset(initial.turnId);
    schedule();
  }
  return { receive, current: id => !closed && turn?.id === id, close() { closed = true; clearTimeout(timer); turn = null; seen.clear(); } };
}
