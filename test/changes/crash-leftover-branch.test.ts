import { describe } from 'vitest';
import { killedAtEveryPoint, leftoversOf, type Scenario } from './crash.js';

const scenario: Scenario = { regress: true, fastPeople: false, real: false };

describe('branches that were there before', async () => {
  killedAtEveryPoint({ ...scenario, leftovers: await leftoversOf(scenario) });
});
