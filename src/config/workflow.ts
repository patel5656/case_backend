// The 7-stage workflow (unchanged): Onboarding -> Strategy -> Forms -> Drafting & Review ->
// Final Package -> Filed -> I-485 (optional). Mirrors the frontend WORKFLOW_STAGES.
export const WORKFLOW_STAGE_COUNT = 7;
export const REVIEW_STAGE = 4; // "Petition Drafting & Review" - the only stage with a review gate

export const WORKFLOW_STAGE_NAMES: Record<number, string> = {
  1: 'Consultation & Onboarding',
  2: 'Case Strategy & Recommenders',
  3: 'Forms Preparation',
  4: 'Petition Drafting & Review',
  5: 'Final Package Preparation',
  6: 'Filed with USCIS & Tracking',
  7: 'Concurrent Form I-485 (Optional)'
};
