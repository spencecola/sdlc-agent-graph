#!/usr/bin/env node
import { main } from "../src/cli.mjs";

const code = await main();
// `serve` keeps running; everything else exits with its code.
if (code !== null) process.exitCode = code;
