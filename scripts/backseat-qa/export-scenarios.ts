/** Dump the scenario matrix as JSON for analyze.py. */
import { SCENARIOS } from './scenarios';
process.stdout.write(JSON.stringify(SCENARIOS));
