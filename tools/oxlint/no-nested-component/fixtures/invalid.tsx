declare const useEffect: (effect: () => void, deps?: unknown[]) => void;
declare const Stub: (props: { active?: boolean }) => unknown;

export function OuterWithArrow() {
  // reported
  const InnerTooltip = ({ active }: { active?: boolean }) => {
    return active ? <div>tip</div> : null;
  };
  return (
    <div>
      <InnerTooltip active />
      <InnerTooltip />
    </div>
  );
}

export function OuterWithFunctionDeclaration() {
  // reported
  function InnerBadge() {
    return <span>badge</span>;
  }
  return <InnerBadge />;
}

export function OuterWithFunctionExpression() {
  // reported
  const InnerBadge = function InnerBadgeExpression() {
    return <span>badge</span>;
  };
  return <InnerBadge />;
}

export function OuterWithNestedCallback() {
  // reported
  const InnerTooltip = () => <span>tip</span>;
  useEffect(() => {
    const render = () => <InnerTooltip />;
    render();
  }, []);
  return <InnerTooltip />;
}

export function OuterWithNestedComponent() {
  // reported
  const Inner = () => {
    // reported
    const Deep = () => <span>deep</span>;
    return <Deep />;
  };
  return <Inner />;
}

export function OuterWithInnerShadow() {
  // reported
  const Inner = () => <span>outer</span>;
  const child = () => {
    const Inner = Stub;
    return <Inner active />;
  };
  return (
    <div>
      <Inner />
      {child()}
    </div>
  );
}

export function OuterWithNestedAfterCallback() {
  // reported
  const Inner = () => <span>inner</span>;
  const callback = () => {
    // reported
    const Deep = () => <span>deep</span>;
    return <Deep />;
  };
  return (
    <div>
      <Inner />
      {callback()}
    </div>
  );
}
