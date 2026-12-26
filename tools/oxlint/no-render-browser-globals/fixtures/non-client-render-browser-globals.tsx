function NotAClientComponent() {
  const width = window.innerWidth;
  return <div title={document.title}>{width}</div>;
}

export { NotAClientComponent };
