// Scope navigation to the catalog of the locally approved account. The wire
// protocol never accepts a filesystem path, a provider, an SDK cursor or a policy.
import { randomUUID } from 'node:crypto';
import { basename, dirname } from 'node:path';
import { validId } from './wake.mjs';

export function problem(code) {
  return Object.assign(new Error(code), { code });
}

export function deviceView(catalog, initialThread) {
  let selected = initialThread;
  let search = '', listCursor, historyCursor, selectedLoaded = false;
  const projects = new Map(), byDirectory = new Map();
  const creations = new Map();

  function project(row) {
    if (!row.cwd) return null;
    let entry = byDirectory.get(row.cwd);
    if (!entry) {
      const folder = basename(row.cwd) || row.cwd;
      const parent = basename(dirname(row.cwd));
      const label = parent && folder !== parent ? parent + ' / ' + folder : folder;
      entry = { id: randomUUID(), name: label.slice(-110), cwd: row.cwd, anchor: row.id };
      projects.set(entry.id, entry);
      byDirectory.set(entry.cwd, entry);
    }
    entry.anchor = row.id;
    return entry;
  }

  function summarize(row) {
    const folder = project(row);
    return { id: row.id, title: String(row.title || '新对话').slice(0, 150),
      projectId: folder?.id ?? null, project: folder?.name || '无项目', updatedAt: row.updatedAt };
  }

  async function list({ query = '', more }) {
    if (typeof query !== 'string' || query.length > 200) throw problem('invalid_input');
    if (more && (query !== search || !listCursor)) throw problem('list_changed');
    const result = await catalog.list({ cursor: more ? listCursor : undefined, search: query });
    search = query;
    listCursor = result.nextCursor;
    return { threads: result.threads.map(summarize), more: Boolean(listCursor), query };
  }

  async function create({ projectId, id }) {
    if (creations.has(id)) return creations.get(id);
    const folder = projects.get(projectId);
    if (!folder || (await catalog.get(folder.anchor)).cwd !== folder.cwd) throw problem('project_unavailable');
    const row = await catalog.create(folder.cwd);
    creations.set(id, row);
    return row;
  }

  async function navigate(packet) {
    if (packet.type === 'catalog') return list(packet);
    if (packet.type === 'create') {
      const row = await create(packet);
      selected = row.id;
      selectedLoaded = true;
      historyCursor = null;
      return { thread: summarize(row), messages: [], more: false };
    }
    const id = packet.threadId || selected;
    if (!validId(id)) throw problem('thread_unavailable');
    if (packet.type === 'older' && (!historyCursor || !selectedLoaded || id !== selected)) {
      throw problem('list_changed');
    }
    const options = { actions: packet.actions === true, progress: packet.progress === true,
      cursor: packet.type === 'older' ? historyCursor : undefined };
    // Older catalog adapters still require a separate authorized lookup.
    const { thread, page } = catalog.historyWithThread
      ? await catalog.historyWithThread(id, options)
      : { thread: await catalog.get(id), page: await catalog.history(id, options) };
    if (thread?.id !== id) throw problem('thread_unavailable');
    selected = id;
    selectedLoaded = true;
    historyCursor = page.nextCursor;
    return { thread: summarize(thread), messages: page.messages, more: Boolean(historyCursor) };
  }

  return {
    get selected() { return selected; },
    get loaded() { return selectedLoaded; },
    navigate,
    image(threadId, id) {
      if (!selectedLoaded || threadId !== selected || !validId(id)) throw problem('image_unavailable');
      return catalog.image(threadId, id);
    },
    send(id, text, options) {
      if (!selectedLoaded || id !== selected) throw problem('thread_unavailable');
      return catalog.send(selected, text, options);
    },
    close() { catalog.close(); projects.clear(); byDirectory.clear(); creations.clear(); }
  };
}
