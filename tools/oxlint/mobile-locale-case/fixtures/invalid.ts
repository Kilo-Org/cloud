declare const value: string;

value.toLocaleLowerCase(); // reported
value.toLocaleUpperCase(); // reported
value.toLocaleLowerCase(undefined); // reported
value.toLocaleUpperCase(void 0); // reported
value['toLocaleLowerCase'](); // reported
value.toLocaleUpperCase?.(); // reported
value?.['toLocaleLowerCase'](); // reported
value.toLocaleLowerCase(undefined); // reported
value[`toLocaleLowerCase`](); // reported
value['toLocaleUpperCase' as const](); // reported
value['toLocaleLowerCase'](); // reported
