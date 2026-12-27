import { describe } from 'vitest';
import { killedAtEveryPoint, type Scenario } from './crash.js';

describe.each<Scenario>([
  { regress: true, fastPeople: false, real: false },
  { regress: true, fastPeople: true, real: false },
])('killed at any point: regress=$regress fastPeople=$fastPeople real=$real', killedAtEveryPoint);
