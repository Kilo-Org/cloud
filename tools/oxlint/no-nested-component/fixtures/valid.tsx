declare function memo<T>(component: T): T;
declare function forwardRef<T>(component: T): T;

export const ModuleArrow = () => <span>module arrow</span>;

export function ModuleFunction() {
  return <span>module function</span>;
}

export const ModuleMemo = memo(() => <span>memo</span>);

export const ModuleForwardRef = forwardRef(() => <span>forward ref</span>);

export function OuterWithUnusedNested() {
  const NotRendered = () => <span>never rendered</span>;
  return <div />;
}

export function createTooltipComponent() {
  const CreatedTooltip = () => <span>created</span>;
  return CreatedTooltip;
}

export function OuterWithShadowedParameter() {
  const Inner = () => <span>outer</span>;
  return [1].map(Inner => <Inner />);
}

export function OuterWithShadowedLocal() {
  const Inner = () => <span>outer</span>;
  const render = () => {
    const Inner = ModuleArrow;
    return <Inner />;
  };
  return render();
}

export function OuterWithNestedMemo() {
  const Wrapped = memo(() => <span>wrapped</span>);
  return <Wrapped />;
}
