# Security Policy

## Reporting a vulnerability

Please **do not** report security problems in public issues, pull requests or discussions.

Report them privately through GitHub instead:

1. Open the **Security** tab of this repository.
2. Click **Report a vulnerability**.
3. Describe the problem: which part is affected (extension, website, admin console or backend), how to reproduce it, and what an attacker could do with it.

Only the maintainer can see the report. Please give the maintainer reasonable time to fix the problem before you disclose it publicly.

VCO is maintained by one person, so replies are best-effort and there is no guaranteed response time.

## Supported versions

Only the latest code on the `main` branch receives security fixes.

## Self-hosted deployments

If you run VCO for other people, you are responsible for your own deployment. Follow the security settings in [DEPLOYMENT.md](DEPLOYMENT.md), keep dependencies up to date, and never commit your `.env` file or keys.
