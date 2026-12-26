import { Check, Edit } from 'lucide-react';
import type { ReactNode } from 'react';

function Button(props: { children?: ReactNode }) {
  return <button {...props} />;
}

export function InvalidIconButtons() {
  return (
    <div>
      <button data-reported title="Edit organization name">
        <Edit />
      </button>
      <Button data-reported title="Save">
        <Check />
      </Button>
      <button data-reported>
        <svg>
          <path d="M0 0" />
        </svg>
      </button>
      <button data-reported>
        <img alt="" src="icon.png" />
      </button>
      <button data-reported>
        <img src="icon.png" />
      </button>
      <button data-reported>
        <span aria-hidden="true">
          <Edit />
        </span>
      </button>
      <button data-reported aria-label="">
        <Edit />
      </button>
      <button data-reported onClick={() => {}} />
      <button data-reported>
        {''}
        <Edit />
      </button>
      <button data-reported title="Edit">
        <Edit aria-hidden="true" />
      </button>
      <Button data-reported>
        <span>
          <Edit />
        </span>
      </Button>
      <button data-reported>
        {' '}
        <Edit />{' '}
      </button>
      <button data-reported aria-label={null}>
        <Edit />
      </button>
      <button data-reported aria-label={false}>
        <Edit />
      </button>
      <button data-reported>
        <img alt={null} src="icon.png" />
      </button>
      <button data-reported aria-label={undefined}>
        <Edit />
      </button>
      <button data-reported aria-label={void 0}>
        <Edit />
      </button>
      <Button data-reported aria-labelledby={undefined}>
        <Check />
      </Button>
      <button data-reported aria-label={``}>
        <Edit />
      </button>
      <button data-reported>
        <img alt={undefined} src="icon.png" />
      </button>
      <button data-reported aria-hidden={`false`}>
        <Edit />
      </button>
      <button data-reported>
        {``}
        <Edit />
      </button>
      <button data-reported>
        {undefined}
        <Edit />
      </button>
      <button data-reported>
        {void 0}
        <Edit />
      </button>
    </div>
  );
}
