import { describe } from 'vitest';
import { killedAtEveryPoint, type Scenario } from './crash.js';

describe.each<Scenario>([
  { regress: false, fastPeople: true, real: true },
  { regress: true, fastPeople: true, real: true },
])('killed at any point: regress=$regress fastPeople=$fastPeople real=$real', killedAtEveryPoint);
