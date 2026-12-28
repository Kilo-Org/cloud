import type { ColumnBaseConfig, MakeColumnConfig } from 'drizzle-orm';
import { type AnyPgTable, PgColumn, PgIntColumnBaseBuilder, customType } from 'drizzle-orm/pg-core';

const stringType = (type: string) => customType<{ data: string }>({ dataType: () => type });

export const accountId = stringType('uts.account_id');
export const audience = stringType('uts.audience');
export const clientId = stringType('uts.client_id');
export const countryCode = stringType('uts.country_code');
export const email = stringType('uts.email');
export const pkceChallenge = stringType('uts.pkce_challenge');
export const scope = stringType('uts.scope');

export const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });
export const sha256 = customType<{ data: Buffer }>({ dataType: () => 'uts.sha256' });
export const scopeSet = customType<{ data: string[]; driverData: string[] }>({
  dataType: () => 'uts.scope_set',
});
export const xid8 = customType<{ data: string; driverData: string | bigint }>({
  dataType: () => 'xid8',
  fromDriver: String,
});

type Int8Config<Name extends string> = {
  name: Name;
  dataType: 'string';
  columnType: 'PgInt8String';
  data: string;
  driverParam: string;
  enumValues: undefined;
};

class PgInt8String<T extends ColumnBaseConfig<'string', 'PgInt8String'>> extends PgColumn<T> {
  getSQLType(): string {
    return 'bigint';
  }

  override mapFromDriverValue(value: string | bigint): string {
    return String(value);
  }
}

// Kit can describe identity sequences only on an integer column builder. Like pg's default
// int8 parser, keep every digit without converting the result to a JS number.
class Int8StringBuilder<Name extends string> extends PgIntColumnBaseBuilder<Int8Config<Name>> {
  constructor(name: Name) {
    super(name, 'string', 'PgInt8String');
  }

  build<Table extends string>(table: AnyPgTable<{ name: Table }>) {
    return new PgInt8String<MakeColumnConfig<Int8Config<Name>, Table>>(table, this.config);
  }
}

export function bigintString<Name extends string>(name: Name) {
  return new Int8StringBuilder(name);
}
