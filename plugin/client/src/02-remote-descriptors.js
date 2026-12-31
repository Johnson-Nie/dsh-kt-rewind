  // ============================================================================
  // client/src/02-remote-descriptors.js — Typert Remote 描述符（与宿主 typert 清单同形）
  // 由 scripts/build-client.mjs 按清单顺序拼接进 client/index.js；请勿单独加载或手改生成物。
  // ============================================================================
  // --- Typert Remote descriptors（与宿主 typert 清单保持同形；改这里必须同步
  // lib/wire.mjs 的 ktRewind 描述符）。codec 只需 mode:'strict' + create()。---
  var SOURCE_LOCATION = Object.freeze({ file: 'lib/wire.mjs', line: 1, column: 1 })

  function failShape(field, value) {
    throw new Error('client ktRewind: unexpected ' + field + ' value ' + String(value))
  }

  function assertPlain(value, field) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) failShape(field, value)
    return value
  }

  function parseSessionId(value) {
    if (typeof value === 'string' && value.length > 0) return value
    return failShape('sessionId', value)
  }

  function parseSeq(value) {
    if (typeof value === 'number' && isFinite(value) && Math.floor(value) === value && value >= 0) return value
    return failShape('seq', value)
  }

  function parseRewindResult(value) {
    assertPlain(value, 'rewindResult')
    return value
  }

  function parseCheckpointList(value) {
    assertPlain(value, 'checkpointList')
    if (!Array.isArray(value.rows)) failShape('checkpointList.rows', value.rows)
    return value
  }

  function parseString(value) {
    if (typeof value === 'string') return value
    return failShape('string', value)
  }

  function parseHandoffResult(value) {
    assertPlain(value, 'handoffResult')
    return value
  }

  function parseJsonResult(value) {
    assertPlain(value, 'jsonResult')
    return value
  }

  function strictCodec(typeSymbol, parser) {
    return Object.freeze({
      mode: 'strict',
      typeSymbol: typeSymbol,
      create: function () { return { parse: parser } },
    })
  }

  function param(name, parser) {
    return Object.freeze({
      name: name,
      wire: name,
      source: 'json',
      codec: strictCodec(PACKAGE + '/types#' + name, parser),
    })
  }

  function descriptor(method, parameters, resultTypeSymbol, resultParser) {
    return Object.freeze({
      id: PACKAGE + '#ktRewind/' + method,
      service: 'ktRewind',
      namespace: 'ktRewind',
      method: method,
      invocation: Object.freeze({ kind: 'direct' }),
      parameters: Object.freeze(parameters),
      result: strictCodec(PACKAGE + '/types#' + resultTypeSymbol, resultParser),
      sourceLocation: SOURCE_LOCATION,
    })
  }

  var SESSION_ID_PARAM = param('sessionId', parseSessionId)
  var SEQ_PARAM = param('seq', parseSeq)
  var FOCUS_PARAM = param('focus', parseString)
  var POLICY_PARAM = param('policyJson', parseString)
  var OPTIONS_PARAM = param('optionsJson', parseString)
  var OP_PARAM = param('opJson', parseString)

  var REWIND_INVOCATIONS = Object.freeze([
    descriptor('listCheckpoints', [SESSION_ID_PARAM], 'CheckpointList', parseCheckpointList),
    descriptor('rewindTo', [SESSION_ID_PARAM, SEQ_PARAM], 'RewindResult', parseRewindResult),
    descriptor('retryTurn', [SESSION_ID_PARAM, SEQ_PARAM], 'RewindResult', parseRewindResult),
    descriptor('deleteMessage', [SESSION_ID_PARAM, SEQ_PARAM], 'RewindResult', parseRewindResult),
    descriptor('deleteTurn', [SESSION_ID_PARAM, SEQ_PARAM], 'RewindResult', parseRewindResult),
    descriptor('withdrawMessage', [SESSION_ID_PARAM, SEQ_PARAM], 'RewindResult', parseRewindResult),
    descriptor('undo', [SESSION_ID_PARAM], 'RewindResult', parseRewindResult),
    descriptor('handoffSession', [SESSION_ID_PARAM, FOCUS_PARAM], 'HandoffResult', parseHandoffResult),
    descriptor('handoffOptions', [SESSION_ID_PARAM], 'JsonResult', parseJsonResult),
    descriptor('handoffSessionWithOptions', [SESSION_ID_PARAM, FOCUS_PARAM, OPTIONS_PARAM], 'HandoffResult', parseHandoffResult),
    descriptor('tidyGet', [], 'JsonResult', parseJsonResult),
    descriptor('tidySavePolicy', [POLICY_PARAM], 'JsonResult', parseJsonResult),
    descriptor('tidyCall', [OP_PARAM], 'JsonResult', parseJsonResult),
  ])
