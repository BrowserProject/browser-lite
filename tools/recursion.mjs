// Which functions of the engine can come back to themselves, and a small set of them that every such
// cycle goes through (for tools/stack-guards.mjs).
//
// A virtual call may reach every function in its slot of any class. All classes in one graph put half
// of the engine into one cycle, so they are taken apart into families: vtables that share a function
// have a common base class. The cycles looked for are those of direct calls only, those with the
// virtual functions of one family, and those with all families of more than one class together.
// Not seen: a cycle through several classes without a relative (mostly the wrappers of lambdas), and
// one through function pointers of C code, whose recursions have limits of their own.

/**
 * Finds cycles among `count` vertices: find(starts, edges, removed) lists the strongly connected
 * components (Tarjan's algorithm, without recursion) that can be reached and hold a cycle.
 */
function cycleFinder(count) {
  const order = new Int32Array(count).fill(-1);
  const low = new Int32Array(count);
  const open = new Uint8Array(count);
  return (starts, edges, removed) => {
    const visited = [];
    const stack = [];
    const path = [];
    const components = [];
    const enter = (vertex) => {
      order[vertex] = low[vertex] = visited.push(vertex);
      stack.push(vertex);
      open[vertex] = 1;
      path.push({ vertex, targets: edges(vertex), next: 0 });
    };
    for (const start of starts) {
      if (order[start] >= 0 || removed[start]) continue;
      enter(start);
      while (path.length) {
        const top = path[path.length - 1];
        const { vertex, targets } = top;
        if (top.next < targets.length) {
          const target = targets[top.next++];
          if (removed[target]) continue;
          if (order[target] < 0) enter(target);
          else if (open[target] && order[target] < low[vertex]) low[vertex] = order[target];
          continue;
        }
        path.pop();
        if (path.length) {
          const caller = path[path.length - 1].vertex;
          if (low[vertex] < low[caller]) low[caller] = low[vertex];
        }
        if (low[vertex] !== order[vertex]) continue;
        const component = stack.splice(stack.lastIndexOf(vertex));
        for (const member of component) open[member] = 0;
        if (component.length > 1 || targets.includes(vertex)) components.push(component);
      }
    }
    for (const vertex of visited) order[vertex] = -1;
    return components;
  };
}

/**
 * cut(starts, edges, removed, cost) removes vertices until no cycle is left, those first that many
 * edges of a cycle go through.
 */
function cycleCutter(count) {
  const find = cycleFinder(count);
  const member = new Int32Array(count).fill(-1);
  const incoming = new Int32Array(count);
  const outgoing = new Int32Array(count);
  const cut = (starts, edges, removed, cost) => {
    const components = find(starts, edges, removed);
    if (!components.length) return;
    for (const [number, component] of components.entries())
      for (const vertex of component) {
        member[vertex] = number;
        incoming[vertex] = outgoing[vertex] = 0;
      }
    for (const [number, component] of components.entries()) {
      const own = [];
      for (const vertex of component)
        for (const target of edges(vertex)) {
          if (member[target] !== number) continue;
          if (target === vertex) own.push(vertex);
          incoming[target]++;
          outgoing[vertex]++;
        }
      // Those that call themselves, else some at once in the large ones, then look again
      const value = (vertex) => (incoming[vertex] * outgoing[vertex]) / cost(vertex);
      const chosen = own.length
        ? own
        : component
            .map((vertex) => [value(vertex), vertex])
            .sort((a, b) => b[0] - a[0] || a[1] - b[1])
            .slice(0, Math.max(1, Math.floor(component.length / 100)))
            .map(([, vertex]) => vertex);
      for (const vertex of chosen) removed[vertex] = 1;
    }
    for (const component of components) for (const vertex of component) member[vertex] = -1;
    // Later cycles lie in the ones that were found
    cut(components.flat(), edges, removed, cost);
  };
  return cut;
}

/** The vtables grouped by families: lists of vtables. */
function families(vtables, functions) {
  const parent = vtables.map((_, index) => index);
  const root = (index) => {
    while (parent[index] !== index) index = parent[index] = parent[parent[index]];
    return index;
  };
  // The linker folds equal functions into one, so small ones, lambdas and functions in different
  // slots relate nothing
  const slots = new Map();
  for (const vtable of vtables)
    for (const [slot, index] of vtable.entries())
      if (index !== undefined)
        slots.set(index, slots.has(index) && slots.get(index) !== slot ? -1 : slot);
  const relates = (index) => {
    const entry = functions[index];
    if (!entry || slots.get(index) < 0 || /CallableWrapper|::~/.test(entry.name)) return false;
    return entry.calls.length > 0 || entry.indirect.length > 0 || entry.locals > 2;
  };
  const first = new Map();
  for (const [number, vtable] of vtables.entries())
    for (const index of vtable) {
      if (index === undefined || !relates(index)) continue;
      if (first.has(index)) parent[root(number)] = root(first.get(index));
      else first.set(index, number);
    }
  const groups = new Map();
  for (const [number, vtable] of vtables.entries()) {
    const key = root(number);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(vtable);
  }
  return [...groups.values()];
}

/**
 * Indices of functions that every cycle of the call graph (tools/call-graph.mjs) goes through, apart
 * from those with a function that is `bounded(index)`. `cost(index)` is higher for one that should rather
 * not be taken.
 */
export function recursionCut({ functions, vtables }, { bounded, cost }) {
  const removed = new Uint8Array(functions.length);
  const direct = functions.map((entry) => entry.calls.filter((index) => functions[index]));
  for (const [index, entry] of functions.entries())
    if (!entry || bounded(index)) removed[index] = 1;
  const before = removed.slice();
  const costs = functions.map((entry, index) => entry && cost(index));
  const costOf = (index) => costs[index];
  const all = [...functions.keys()];
  const cut = cycleCutter(functions.length);
  cut(all, (index) => direct[index] ?? [], removed, costOf);

  const cutFamily = (group) => {
    const targets = new Map();
    for (const vtable of group)
      for (const [slot, index] of vtable.entries()) {
        if (index === undefined || !functions[index] || before[index]) continue;
        const key = `${functions[index].type}:${slot * 4}`;
        if (!targets.has(key)) targets.set(key, new Set());
        targets.get(key).add(index);
      }
    const known = new Map();
    const edges = (index) => {
      let result = known.get(index);
      if (result) return result;
      result = direct[index];
      const virtual = functions[index].indirect.filter((key) => targets.has(key));
      if (virtual.length)
        result = [...new Set([...result, ...virtual.flatMap((key) => [...targets.get(key)])])];
      known.set(index, result);
      return result;
    };
    const starts = new Set([...targets.values()].flatMap((set) => [...set]));
    cut(starts, edges, removed, costOf);
  };
  const groups = families(vtables, functions);
  cutFamily(groups.filter((group) => group.length > 1).flat());
  for (const group of groups) if (group.length === 1) cutFamily(group);
  return all.filter((index) => removed[index] && !before[index]);
}
