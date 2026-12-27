'use strict';

// A database's name: what it is called among its instances, kept with it at its first open, carried by its logs,
// events, spans and messages; and the writers of a process, held by their medium and path, which a second open of
// the same database meets before its engine opens.

const { runDatabaseNameTests } = require('./suites/database-name.js');

runDatabaseNameTests();
