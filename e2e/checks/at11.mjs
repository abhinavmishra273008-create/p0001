// Sets the clock to 11:00 on a trading day, for checks that need an open market:   node --import ./e2e/checks/at11.mjs e2e/checks/algo1.mjs
import { installClock, offsetFor } from '../clock.mjs';
installClock(offsetFor('11:00'));
