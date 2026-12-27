import { describe } from 'vitest';
import { killedAtEveryPoint, type Scenario } from './crash.js';

describe.each<Scenario>([
  { regress: false, fastPeople: false, real: false },
  { regress: false, fastPeople: true, real: false },
])('killed at any point: regress=$regress fastPeople=$fastPeople real=$real', killedAtEveryPoint);
