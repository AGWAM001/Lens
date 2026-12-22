import {
  loadOpenApiSpec,
  buildSpecAjv,
  resolveLiveSpecBaseUrl,
  runLiveSpecValidation,
  formatMarkdownReport,
  postOrUpdateGitHubReport,
} from '../src/openapi/liveValidator'

async function run() {
  const spec = loadOpenApiSpec()
  const ajv = buildSpecAjv(spec)
  // No hard-coded remote fallback: in CI an unset LIVE_API_URL/LENS_URL
  // resolves to undefined and the run skips with a ::warning:: instead of
  // probing a host that is not a Lens deployment. Locally it still defaults
  // to http://localhost:3002.
  const baseUrl = resolveLiveSpecBaseUrl()

  if (baseUrl) {
    console.log(`[live-spec] Target service: ${baseUrl}`)
    console.log(`[live-spec] Validating documented routes in openapi.yaml against live service...`)
  }

  const result = await runLiveSpecValidation(spec, ajv, { baseUrl })
  if (result.skipped) {
    // The ::warning:: line was already logged by the runner.
    process.exit(0)
  }

  const markdown = formatMarkdownReport(result.summary)
  console.log('\n--- Summary Report ---')
  console.log(markdown)

  // Report to single tracking GitHub issue if configured
  const githubResult = await postOrUpdateGitHubReport(markdown)
  if (githubResult.action === 'appended') {
    console.log(`[live-spec] Appended results to existing tracking issue #${githubResult.issueNumber}`)
  } else if (githubResult.action === 'created') {
    console.log(`[live-spec] Created initial tracking issue #${githubResult.issueNumber}`)
  } else {
    console.log(`[live-spec] Report output complete (CI step summary written if available)`)
  }

  // Acceptance criteria: "It reports rather than fails the build, since the live service is not in CI's control."
  process.exit(0)
}

run().catch(err => {
  console.error('[live-spec] Fatal error:', err)
  process.exit(0)
})
