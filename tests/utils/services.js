'use strict';

// Whether a suite that needs a service is skipped. A suite over a real MongoDB or a real S3 API runs where its
// variable names the service and is skipped where it does not — which is right on a developer's machine, and wrong
// in a run that was promised the services: a typo in a variable's name in ci.yml would skip the suite under a green
// check. REQUIRE_SERVICES=1 (CI's test job sets it) makes a missing variable a failure of the file.

/** What a suite's `skip` is for the service `variable` names: false where it is set, else the reason. */
const serviceSkip = (variable) => {
  if (process.env[variable]) return false;
  if (process.env.REQUIRE_SERVICES === '1') {
    throw new Error(`${variable} is unset in a run that requires the services (REQUIRE_SERVICES=1)`);
  }
  return `${variable} unset`;
};

module.exports = { serviceSkip };
