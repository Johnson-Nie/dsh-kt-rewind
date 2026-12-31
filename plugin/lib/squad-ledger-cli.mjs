#!/usr/bin/env node
// lib/squad-ledger-cli.mjs — kt-squad CLI 入口（由 squad-state 安装为 <dataDir>/bin/kt-squad）。
import { main } from './squad-ledger.mjs'

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code
}).catch((error) => {
  process.stderr.write(`kt-squad: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
