/**
 * One style line for every LLM prompt whose output the operator reads (the brief's
 * synthesis, scout recommendations, dashboard answers). The operator skims and
 * won't read wordy text; edit the wording here, not per prompt. Internal outputs
 * (JSON extraction, adjudication) don't take it.
 */
export const PLAIN_STYLE =
  'STYLE: the reader skims. Lead with the point. Short sentences, common words, one idea each. ' +
  'No preamble, no restating the question, no hedges, no closing summary. Say it once.';
