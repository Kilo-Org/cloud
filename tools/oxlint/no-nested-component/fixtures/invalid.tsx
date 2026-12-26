declare const useEffect: (effect: () => void, deps?: unknown[]) => void;
declare const Stub: (props: { active?: boolean }) => unknown;
declare function memo<T>(component: T): T;
declare function forwardRef<T>(component: T): T;
declare const React: {
  readonly memo: <T>(component: T) => T;
  readonly forwardRef: <T>(component: T) => T;
};
declare class Component {}
declare const flag: boolean;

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

export function OuterWithBlockShadow() {
  // reported
  const Inner = () => <span>outer</span>;
  if (flag) {
    const Inner = Stub;
    return <Inner active />;
  }
  return <Inner />;
}

export function OuterWithForwardReferenceFunction() {
  const element = <ForwardFunction />;
  // reported
  function ForwardFunction() {
    return <span>forward function</span>;
  }
  return element;
}

export function OuterWithForwardReferenceClosure() {
  const render = () => <ForwardClosure />;
  // reported
  const ForwardClosure = () => <span>forward closure</span>;
  return render();
}

export function OuterWithNestedClassDeclaration() {
  // reported
  class InnerClass extends Component {
    render() {
      return <span>class</span>;
    }
  }
  return <InnerClass />;
}

export function OuterWithNestedClassExpression() {
  // reported
  const InnerClass = class extends Component {
    render() {
      return <span>class expression</span>;
    }
  };
  return <InnerClass />;
}

export function OuterWithNestedMemo() {
  // reported
  const Wrapped = memo(() => <span>wrapped</span>);
  return <Wrapped />;
}

export function OuterWithNestedReactMemo() {
  // reported
  const Wrapped = React.memo(() => <span>wrapped</span>);
  return <Wrapped />;
}

export function OuterWithNestedForwardRef() {
  // reported
  const Wrapped = forwardRef(() => <span>forwarded</span>);
  return <Wrapped />;
}

export function OuterWithNestedReactForwardRef() {
  // reported
  const Wrapped = React.forwardRef(() => <span>forwarded</span>);
  return <Wrapped />;
}

export function OuterWithNestedMemoIdentifier() {
  // reported
  const Wrapped = memo(Stub);
  return <Wrapped />;
}

export function OuterWithNestedForwardRefIdentifier() {
  // reported
  const Wrapped = forwardRef(Stub);
  return <Wrapped />;
}
