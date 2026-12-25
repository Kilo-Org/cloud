import type { User } from '@kilocode/db/schema';
import { isFeatureFlagEnabled } from '@kilocode/web-shared/lib/posthog-feature-flags';
import { inAppSurveyCreditPromo } from '@kilocode/web-shared/lib/promoCreditCategories';
import { hasUserRedeemedPromoCategory } from '@kilocode/web-shared/lib/promotionalCredits';

type SurveyCreditsProps = {
  hasPaid: boolean;
  user: Pick<
    User,
    'id' | 'google_user_email' | 'has_validation_novel_card_with_hold' | 'microdollars_used'
  >;
};

export const SurveyCredits = async (props: SurveyCreditsProps) => {
  const { user } = props;

  if (!inAppSurveyCreditPromo.customer_requirement(props).success) return null;

  const [isFlagEnabled, hasRedeemedSurveyCredit] = await Promise.all([
    isFeatureFlagEnabled('show-feedback-form', user.id),
    hasUserRedeemedPromoCategory(user.id, inAppSurveyCreditPromo.credit_category),
  ]);

  if (!isFlagEnabled) return null;
  if (hasRedeemedSurveyCredit) return null; //already completed the survey

  return (
    <div className="flex w-full flex-col items-center justify-between gap-2 rounded-lg border border-green-200 bg-green-50 p-6 shadow sm:flex-row">
      <div>
        <h4 className="font-medium text-green-800">Get $5 in Free Credits</h4>
        <p className="text-sm text-green-700">Share your feedback in our quick 2-minute survey</p>
      </div>
      <a
        href={`https://form.typeform.com/to/Oe82ZZlK#user_id=${encodeURIComponent(user.id)}&email=${encodeURIComponent(user.google_user_email)}`}
        target="_blank"
        className="ring-offset-background focus-visible:ring-ring inline-flex h-10 items-center justify-center rounded-md bg-green-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-green-700 focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
      >
        Take Survey
      </a>
    </div>
  );
};
