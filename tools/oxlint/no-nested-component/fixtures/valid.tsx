declare function memo<T>(component: T): T;
declare function forwardRef<T>(component: T): T;
declare const React: {
  readonly memo: <T>(component: T) => T;
  readonly forwardRef: <T>(component: T) => T;
};
declare const flag: boolean;

export const ModuleArrow = () => <span>module arrow</span>;

export function ModuleFunction() {
  return <span>module function</span>;
}

export const ModuleMemo = memo(() => <span>memo</span>);

export const ModuleForwardRef = forwardRef(() => <span>forward ref</span>);

export const ModuleReactMemo = React.memo(() => <span>react memo</span>);

export const ModuleReactForwardRef = React.forwardRef(() => <span>react forward ref</span>);

export const Inner = () => <span>module inner</span>;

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

export function OuterWithBlockLocalNotVisible() {
  if (flag) {
    const Inner = () => <span>block local</span>;
    void Inner;
  }
  return <Inner />;
}

export function OuterWithNamedFunctionExpressionSelfReference() {
  const Inner = () => <span>outer</span>;
  const render = function Inner() {
    return <Inner />;
  };
  return render();
}
