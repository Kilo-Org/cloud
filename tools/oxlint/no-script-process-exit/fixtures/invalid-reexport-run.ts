const execute = async (): Promise<void> => {
  process.exit(1); // reported
};

export { execute as run };
