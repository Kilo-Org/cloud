type ManualSetupStepsProps = {
  ideDescription?: string;
};

export function ManualSetupSteps({ ideDescription = 'Web IDE' }: ManualSetupStepsProps) {
  return (
    <>
      {/* Step 1 */}
      <div className="flex gap-4">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-gray-900 text-sm font-semibold text-white">
          1
        </div>
        <div className="flex-1">
          <h3 className="mb-2 font-semibold">Sign in from {ideDescription}</h3>
          <p className="text-muted-foreground text-sm">
            Open your {ideDescription} settings and choose Kilo Code sign-in. If your editor has no
            sign-in yet, run the Kilo CLI sign-in instead. Your browser opens this page to approve
            the request.
          </p>
        </div>
      </div>

      {/* Step 2 */}
      <div className="flex gap-4">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-gray-900 text-sm font-semibold text-white">
          2
        </div>
        <div className="flex-1">
          <h3 className="mb-2 font-semibold">Return to {ideDescription}</h3>
          <p className="text-muted-foreground text-sm">
            After you approve the sign-in, your editor connects on its own.
          </p>
        </div>
      </div>
    </>
  );
}
