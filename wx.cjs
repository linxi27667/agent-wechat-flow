#!/usr/bin/env node
// AI-Native CLI-First entrypoint for agent-wechat-flow.
// Suppress Node's noisy ExperimentalWarning for node:sqlite so stdout/stderr stay clean for agents.
const originalEmitWarning = process.emitWarning.bind(process)
process.emitWarning = (warning, ...args) => {
  const msg = typeof warning === 'string' ? warning : (warning && warning.message) || ''
  const type = typeof args[0] === 'string' ? args[0] : (warning && warning.name) || ''
  if (
    (type === 'ExperimentalWarning' || /ExperimentalWarning/i.test(String(msg))) &&
    /SQLite/i.test(String(msg))
  ) {
    return
  }
  return originalEmitWarning(warning, ...args)
}

require('./dist/bin/wx.js')
