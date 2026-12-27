import { describe } from 'vitest';
import { killedAtEveryPoint, type Scenario } from './crash.js';

// Changes that end in a revert open both kinds of pull request, so they cover the happy ones too.
describe.each<Scenario>([
  { regress: true, fastPeople: false, real: false, colleague: true },
  { regress: true, fastPeople: true, real: true, colleague: true },
])('an own branch outdated by a colleague: fastPeople=$fastPeople real=$real', killedAtEveryPoint);
