// Machine stacks that threads lend each other in Safari (engine/jit/LentStack.cpp). A lending thread
// has an instance of engine.wasm of its own for that, whose imports the borrowing thread calls: they
// belong to its web worker, like a WebGL context or a pending request. The loan is a struct in engine
// memory: words (state, import, number of arguments, which of them are 64 bit, kind of the result,
// shadow stack pointer), then the values, then the text of an error.
const BL_LOAN = { IMPORT: 1, COUNT: 2, WIDE: 3, KIND: 4, STACK: 5 };
const BL_LOAN_VALUES = 32;
const BL_LOAN_MAX_VALUES = 32;
const BL_LOAN_ERROR = BL_LOAN_VALUES + BL_LOAN_MAX_VALUES * 8;
const BL_LOAN_ERROR_BYTES = 2048;
const BL_RESULT = { NONE: 0, NUMBER: 1, WIDE: 2, ERROR: 3 };

const blLentStacks = {
  supported: ENVIRONMENT_IS_PTHREAD && !ENVIRONMENT_IS_NODE,
  imports: null,
  table: null,

  /** Names of the imported functions of engine.wasm: both threads count them alike. */
  importNames() {
    this.imports ??= WebAssembly.Module.imports(wasmModule).filter(({ kind }) => kind === 'function');
    return this.imports;
  },

  views: (loan) => ({
    words: new Int32Array(wasmMemory.buffer, loan, 8),
    numbers: new Float64Array(wasmMemory.buffer, loan + BL_LOAN_VALUES, BL_LOAN_MAX_VALUES),
    integers: new BigInt64Array(wasmMemory.buffer, loan + BL_LOAN_VALUES, BL_LOAN_MAX_VALUES),
  }),

  /** On the lending thread: makes its instance. */
  prepare(loan, waitForAnswer, stackPointer) {
    self.postMessage({ blLendsStack: true });
    const { words, numbers, integers } = this.views(loan);
    const wait = wasmTable.get(waitForAnswer);
    let instance;
    const call = (index, args) => {
      let wide = 0;
      args.forEach((value, k) => {
        if (typeof value === 'bigint') {
          integers[k] = value;
          wide |= 1 << k;
        } else numbers[k] = value;
      });
      words[BL_LOAN.IMPORT] = index;
      words[BL_LOAN.COUNT] = args.length;
      words[BL_LOAN.WIDE] = wide;
      words[BL_LOAN.STACK] = this.table.get(stackPointer)();
      wait(loan);
      switch (words[BL_LOAN.KIND]) {
        case BL_RESULT.NUMBER:
          return numbers[0];
        case BL_RESULT.WIDE:
          return integers[0];
        case BL_RESULT.ERROR:
          throw UTF8ToString(loan + BL_LOAN_ERROR);
      }
    };
    // What belongs to the machine stack or to no thread at all
    const chunks = [];
    const own = new Map([
      [probeMachineStack, probeMachineStack],
      [isSafari, isSafari],
      [_emscripten_get_now, _emscripten_get_now],
      [
        bl_load_deferred,
        (chunk) => {
          chunks[chunk] ??= new WebAssembly.Instance(blDeferredModule(chunk), {
            bl_primary: instance.exports,
          });
        },
      ],
    ]);
    const imports = {};
    for (const { module, name } of WebAssembly.Module.imports(wasmModule))
      (imports[module] ??= {})[name] = wasmImports[name];
    this.importNames().forEach(({ module, name }, index) => {
      imports[module][name] = own.get(wasmImports[name]) ?? ((...args) => call(index, args));
    });
    instance = new WebAssembly.Instance(wasmModule, imports);
    const tableName = Object.keys(wasmExports).find((name) => wasmExports[name] === wasmTable);
    this.table = instance.exports[tableName];
  },

  /** On the lending thread: runs the call of the loan. */
  run(loan, enter) {
    try {
      this.table.get(enter)(loan);
      return 1;
    } catch (error) {
      this.writeError(loan, error);
      return 0;
    }
  },

  end() {
    this.table = null;
  },

  /** On the borrowing thread: calls the import the lender asked for. */
  answer(loan) {
    const { words, numbers, integers } = this.views(loan);
    const args = Array.from({ length: words[BL_LOAN.COUNT] }, (_, k) =>
      words[BL_LOAN.WIDE] & (1 << k) ? integers[k] : numbers[k],
    );
    let result;
    try {
      result = wasmImports[this.importNames()[words[BL_LOAN.IMPORT]].name](...args);
    } catch (error) {
      this.writeError(loan, error);
      words[BL_LOAN.KIND] = BL_RESULT.ERROR;
      return;
    }
    words[BL_LOAN.KIND] = BL_RESULT.NONE;
    if (typeof result === 'bigint') {
      integers[0] = result;
      words[BL_LOAN.KIND] = BL_RESULT.WIDE;
    } else if (result !== undefined) {
      numbers[0] = Number(result);
      words[BL_LOAN.KIND] = BL_RESULT.NUMBER;
    }
  },

  writeError(loan, error) {
    // As text it goes on through the threads that lent to each other
    const text = error?.stack ? `${error}\n${error.stack}` : String(error);
    stringToUTF8(text, loan + BL_LOAN_ERROR, BL_LOAN_ERROR_BYTES);
  },
};
