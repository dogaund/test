#!/usr/bin/env node
// Добор повторов (AB_REPS): печатает "reopen", если готовый result.json надо
// отложить и докатить --resume до N повторов; иначе "keep". Вызов:
// node scripts/ab-reps-reopen.mjs <X.result.json> <X.runs.json> <N>
import { readFileSync } from "node:fs"
import { repsTopUpNeeded } from "./arch7-ab-lib.mjs"
const [resultPath, runsPath, n] = process.argv.slice(2)
let result = null, runs = []
try { result = JSON.parse(readFileSync(resultPath, "utf8")) } catch {}
try { runs = JSON.parse(readFileSync(runsPath, "utf8")) } catch {}
if (!runs.length && Array.isArray(result?.runs)) runs = result.runs
console.log(repsTopUpNeeded(result, runs, n) ? "reopen" : "keep")
