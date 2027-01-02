declare const value: string;
declare const locale: string;
declare const locales: string[];
declare const options: { readonly locale: string };

value.toLocaleLowerCase('en');
value.toLocaleUpperCase(locale);
value.toLocaleLowerCase(locales);
value.toLocaleUpperCase(options.locale);
value['toLocaleLowerCase']('en');
value.toLocaleUpperCase?.('tr');
value?.toLocaleLowerCase('az');
value.toLowerCase();
value.toUpperCase();
value.normalize();
locales.toLocaleString();
const method = value.toLocaleLowerCase;
void method;
