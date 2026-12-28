# Large functions on a first page (2026-12-28)

In next71 the generated CSS setters took 17 to 27 CPU ms of Liftoff on their
first call, before the first forced layout on both local pages. They reached
2% of their conditional branches there. On the cards, functions of at least
16 KiB took 93 of 340 CPU ms in Liftoff through that layout, on the rows 83
of 336. The interpreter also reached few branches, but dispatches in a hot
loop. All the branches of the WebCore name constructor and memory initializer
ran. Splitting those would leave all the groups on the first path.

The generated setter switch was the largest body with a narrow first path
common to all five pages. The serialization switch only ran on Wikipedia
and MDN. Even a cold side of a branch can run on a first page. Grouping by
property lets the host compile what each page needs without a list of cold
paths or a change to the inlining limits for unrelated loops.

## Reading the measurements

One new Chromium per page at 4 times throttling, no idle warm-up, new Wasm
bytes via an extra custom section, from engine start through one second after
both first paint and load. The five positions below refer to these pages in order.

1. [Cards](../tests/fixtures/scroll-cards.html) through the first height read.
2. [500 rows](../tests/fixtures/scroll-list.html) with the same read, no scrolling.
3. Wikipedia, Switzerland.
4. MDN, CSS.
5. GitHub, WebKit/WebKit.

For the first two, R means compiled by ready, B between ready and the read,
L in the read, P afterwards through paint, F later. W, M and G mark calls
on the three sites. A dot means no observation. The table uses body bytes
from the main module, matched to trace events by both function index and size.
The host's separate stack probes and the JIT's own modules are outside it.

* Liftoff is thread CPU us from Chromium's detailed Wasm trace
  (`wasm.CompileBaseline`). TurboFan is elapsed us, a separate run with
  `--trace-wasm-compilation-times --wasm-num-compilation-tasks=1` and 5.5 s
  after paint and load. Its CPU trace groups many functions in one event
  without indices. Compare neither column to the other nor elapsed times
  across machines. Ranges cover observations across the five pages.
* Branches are percent of distinct `if` and `br_if` sites reached at least once
  in a separate run with [counters](../tools/branch-counts.mjs), excluding
  guards. Coverage counts conditions regardless of their cost.
  Live pages vary. The two clone readers appeared only in the longer GitHub
  trace. Their counters and the two date initializers came from a repeat
  with six seconds after paint and load.
* Shape describes the source of each body.
  G is generated or macro-expanded code, S a switch, L a loop, T a template
  specialization (8 and 16 are character widths), I a large body with
  helpers or initialization. The linked names alone cannot identify which
  helpers LLVM or Binaryen inlined. The CSS [generator trial](status.md#css-setter-groups-2026-12-28)
  compared a direct call with a table lookup.

| Function | Shape | Bytes | Pages | Liftoff | TurboFan | Branches (%) |
| --- | --- | ---: | --- | ---: | ---: | --- |
| BuilderGenerated::applyProperty | G | 315830 | `BBWMG` | 17427..26823 | 385760..777481 | `2 2 22 11 13` |
| CLoop::execute | L | 185980 | `RRWMG` | 9845..13644 | 250314..384147 | `8 7 27 24 24` |
| ExtractorGenerated::extractValueSerialization | G | 178794 | `..WM.` | 9390..9867 | . | `. . <1 <1 .` |
| WebCoreBuiltinNames constructor | G | 161123 | `RRWMG` | 2169..4176 | . | `100 100 100 100 100` |
| LiteralParser::parse 16 | T | 89547 | `..W..` | 3504 | . | `. . <1 . .` |
| LiteralParser::parse 8 | T | 86513 | `..W..` | 3658 | . | `. . 4 . .` |
| __wasm_init_memory | G | 82904 | `RRWMG` | 13357..14739 | 131189 | `100 100 100 100 100` |
| JSGlobalObject::init | I | 71477 | `BBWMG` | 2257..2547 | . | `79 79 79 79 79` |
| replaceUsingRegExpSearch | T | 66166 | `..WMG` | 3666..4176 | 135322..278561 | `. . 14 6 11` |
| LiteralParser::parseRecursively 16 | T | 64114 | `..WM.` | 2951..3187 | 70631..95039 | `. . . 8 .` |
| LiteralParser::parseRecursively 8 | T | 62132 | `..WMG` | 2591..2814 | 76837..104399 | `. . . 10 9` |
| CSSPropertyParsing::parseStylePropertyLonghand | G | 61416 | `BBWMG` | 1227..2379 | 60564..93523 | `7 7 18 16 24` |
| HTMLTokenizer::processToken | L | 60957 | `BBWMG` | 1686..2666 | 77638..139693 | `18 18 22 24 17` |
| LLInt Compiler::emitInstruction | S | 60118 | `B.WM.` | 1632..2210 | 100083 | `2 . . 5 .` |
| Options::initializeWithOptionsCustomization lambda | G | 57753 | `RRWMG` | 738..1488 | . | `50 50 50 50 50` |
| arrayProtoFuncSort | T | 57553 | `..WM.` | 2843..3840 | 103766..105575 | `. . 5 6 .` |
| sqlite3VdbeExec | L | 55911 | `BBWMG` | 2938..4435 | 126152..176215 | `15 15 20 17 18` |
| BuiltinNames constructor | G | 54618 | `RRWMG` | 613..1114 | . | `49 49 49 49 49` |
| Lexer::lexWithoutClearingLineTerminator 16 | T | 53186 | `..WMG` | 1861..2351 | 61927..112970 | `. . 24 26 29` |
| HTMLNames::init | G | 52195 | `BBWMG` | 769..1342 | . | `100 100 100 100 100` |
| createJSHTMLWrapper | G | 50043 | `BBWMG` | 1103..2113 | 49334..92319 | `2 2 34 41 18` |
| WritableStreamInternalsBuiltinsWrapper constructor | G | 48811 | `RRWMG` | 510..907 | . | `71 71 71 71 71` |
| JSDOMWindow::finishCreation | I | 44043 | `BBWMG` | 1023..1701 | . | `81 81 82 81 81` |
| Lexer::lexWithoutClearingLineTerminator 8 | T | 43360 | `BBWMG` | 1276..1813 | 41588..74009 | `27 26 39 36 42` |
| BytecodeIntrinsicRegistry constructor | G | 40165 | `RRWMG` | 422..829 | . | `71 71 71 71 71` |
| runInternalMicrotask | S | 39612 | `..WMG` | 2108..2310 | 58479..62147 | `. . 4 18 14` |
| ReadableStreamInternalsBuiltinsWrapper constructor | G | 37054 | `RRWMG` | 377..674 | . | `71 71 71 71 71` |
| LLInt Compiler::emitHelper | S | 35578 | `B.WM.` | 1204..1303 | . | `79 . . 89 .` |
| findNoNamespaceNodeName 8 | G | 34855 | `..WMG` | 881..955 | 23417 | `. . 1 2 1` |
| arrayProtoFuncJoin | T | 33270 | `BBWMG` | 1240..1942 | 26845..75307 | `3 <1 3 <1 3` |
| Serialize Color::operator() | T | 32777 | `..W..` | 1265 | . | `. . <1 . .` |
| CloneDeserializer::readDerivedTerminal | S | 30247 | `....G` | 1013 | 44958 | `. . . . 0` |
| JSCSSStylePropertiesPrototype::finishCreation | G | 29996 | `FFWM.` | 632..751 | . | `86 86 86 86 .` |
| URLParser::parse 16 | T | 29839 | `..WMG` | 978..1223 | 22693..73176 | `. . 17 6 11` |
| EventNames constructor | G | 29158 | `BBWMG` | 288..533 | . | `92 92 92 92 92` |
| WritableStreamInternalsBuiltinFunctions::init | G | 27215 | `BBWMG` | 514..925 | . | `100 100 100 100 100` |
| CSSPropertyParsing::parseStylePropertyShorthand | G | 27114 | `BBWMG` | 456..846 | 15195..43318 | `20 20 25 24 33` |
| VM constructor | I | 26826 | `RRWMG` | 560..1005 | . | `57 57 57 57 57` |
| felem_inv_164689 | I | 26764 | `..W.G` | 327..466 | 12188 | `. . 100 . 100` |
| LiteralParser::tryJSONPParse 16 | T | 26445 | `..W..` | 916 | . | `. . 11 . .` |
| yy_reduce | G | 26304 | `BBWMG` | 1052..1531 | 27965..78023 | `9 9 12 12 9` |
| SVGNames::init | G | 25856 | `BBWMG` | 281..551 | . | `100 100 100 100 100` |
| Parser::parseAssignmentExpression AST 8 | T | 25514 | `BBWMG` | 694..1318 | 19073..58663 | `35 35 43 44 39` |
| Parser::parseAssignmentExpression AST 16 | T | 25496 | `..WMG` | 1047..1254 | 28815..33307 | `. . 42 47 48` |
| LiteralParser::tryJSONPParse 8 | T | 25462 | `BBWMG` | 774..1132 | . | `4 4 13 4 <1` |
| Interpolation::WrapperMap constructor | G | 25365 | `..W.G` | 152..277 | . | `. . n/a . n/a` |
| CloneDeserializerBase::deserialize | T | 24894 | `....G` | 1041 | 36375 | `. . . . 9` |
| URLParser::parse 8 | T | 24231 | `BBWMG` | 500..778 | 22879..67905 | `13 13 24 21 20` |
| CSSValue::visitDerived cssText lambda | T | 24201 | `..W..` | 1070 | 18651..27657 | `. . 2 . .` |
| SerializedScriptValue::create | I | 23998 | `..W.G` | 886..1177 | 44376 | `. . 14 . 14` |
| felem_inv_164662 | I | 23693 | `..WMG` | 388..566 | . | `. . 100 100 100` |
| DateFormatSymbols::initializeData | I | 23637 | `..W..` | 562 | . | `. . 34 . .` |
| BytecodeGenerator::emitBinaryOp | S | 23315 | `BBWMG` | 510..586 | 12753..24910 | `10 5 30 31 26` |
| JSGlobalObject::visitChildren | G | 22530 | `F.WM.` | 396..587 | . | `47 . 47 48 .` |
| Parser::parseMemberExpression AST 16 | T | 22217 | `..WMG` | 649..959 | 16961..74705 | `. . 41 44 47` |
| Parser::parseMemberExpression AST 8 | T | 22214 | `BBWMG` | 446..810 | 18050..70424 | `28 28 47 47 37` |
| sqlite3Pragma | S | 22194 | `BBWMG` | 807..1289 | . | `16 16 16 16 16` |
| initializeTagNameStrings | G | 21811 | `BBWMG` | 304..506 | . | `65 65 65 65 65` |
| CachedResourceLoader::requestResource | I | 21800 | `BBWMG` | 956..1244 | 79238 | `15 15 45 46 45` |
| sqlite3Select | I | 21796 | `BBWMG` | 725..1073 | . | `9 9 9 9 9` |
| typedArrayViewProtoFuncSlice | T | 21357 | `...M.` | 595 | . | `. . . 4 .` |
| Document destructor | I | 21030 | `BBWM.` | 716..886 | . | `37 37 38 38 .` |
| ReadableStreamInternalsBuiltinFunctions::init | G | 20641 | `BBWMG` | 508..909 | . | `100 100 100 100 100` |
| JSObject::ordinaryToPrimitive | I | 20392 | `..WM.` | 675..822 | 78660 | `. . 19 11 6` |
| CommonIdentifiers constructor | G | 20097 | `RRWMG` | 124..282 | . | `100 100 100 100 100` |
| IntlDateTimeFormat::initializeDateTimeFormat | I | 19334 | `..W..` | 519 | . | `. . 29 . .` |
| toJSNewlyCreated Event | G | 19114 | `..W..` | 733 | . | `. . 6 . .` |
| point_add_164682 | I | 19026 | `..WMG` | 442..648 | 8088..9948 | `. . 100 100 100` |
| Style::toStyleColor | S | 19007 | `BBWMG` | 524..956 | 24354..42571 | `3 2 3 4 3` |
| BytecodeGenerator constructor | I | 18645 | `BBWMG` | 664..1117 | 17639..20895 | `26 26 52 45 41` |
| CodeBlock::finishCreation | I | 18609 | `BBWMG` | 842..1230 | 14687..61719 | `33 32 39 45 44` |
| CSSCalc::parseCalcFunction | S | 18501 | `BBWMG` | 256..507 | 8881..12836 | `5 5 10 5 21` |
| Parser::parseAssignmentExpression syntax 8 | T | 18277 | `BBWMG` | 420..874 | 12389..23414 | `32 32 35 36 43` |
| Parser::parseAssignmentExpression syntax 16 | T | 18265 | `..WMG` | 672..798 | 19946..23427 | `. . 39 39 42` |
| FlexFormattingContext::layout | I | 17812 | `.LWMG` | 652..1312 | 17373..50618 | `. 43 63 48 65` |
| LiteralParser::parseRecursivelyEntry 16 | T | 17265 | `..WM.` | 604..626 | . | `. . . <1 .` |
| cf2_interpT2CharString | L | 17255 | `..W..` | 1005 | . | `. . 14 . .` |
| CSSCalc::Child::switchOn copyAndSimplify lambda | T | 17230 | `BBWMG` | 252..462 | 14802..62258 | `<1 <1 7 5 13` |
| TransformStreamInternalsBuiltinsWrapper constructor | G | 17166 | `RRWMG` | 161..322 | . | `71 71 71 71 71` |
| session_mem_recv | L | 16927 | `..WMG` | 812..1156 | 19909..28975 | `. . 25 28 24` |
| CSSPropertyParserHelpers::consumeBasicShape | S | 16908 | `..WMG` | 669..914 | . | `. . 17 5 18` |
| LiteralParser::parseRecursivelyEntry 8 | T | 16720 | `..WMG` | 545..603 | . | `. . 2 1 <1` |
| Interpreter::executeProgram | I | 16565 | `BBWMG` | 707..1069 | . | `6 6 18 6 6` |
| ConvertWOFF2ToTTF | I | 16501 | `...M.` | 1081 | 32953 | `. . . 60 .` |
| Style::createPlatformGradient | T | 16407 | `.P..G` | 548..600 | . | `. 3 . . 3` |
