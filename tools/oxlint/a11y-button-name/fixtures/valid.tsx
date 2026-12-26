import { Check, Edit } from 'lucide-react';
import type { ReactNode } from 'react';

function Button(props: { children?: ReactNode; asChild?: boolean }) {
  return <button {...props} />;
}

export function ValidIconButtons({
  isOpen,
  label,
  alt,
  html,
}: {
  isOpen: boolean;
  label: string;
  alt: string;
  html: string;
}) {
  return (
    <div>
      <button aria-label="Edit organization name">
        <Edit />
      </button>
      <button title="Edit" aria-label="Edit organization name">
        <Edit />
      </button>
      <Button aria-labelledby="plan-heading">
        <Check />
      </Button>
      <button>
        Save
        <Check />
      </button>
      <Button>Save</Button>
      <button>
        <Edit />
        <span className="sr-only">Close</span>
      </button>
      <button>{isOpen && <Edit />}</button>
      <button {...{ onClick: () => {} }}>
        <Edit />
      </button>
      <Button asChild>
        <a href="/settings">
          <Edit />
        </a>
      </Button>
      <button dangerouslySetInnerHTML={{ __html: html }} />
      <button aria-hidden="true">
        <Edit />
      </button>
      <button aria-hidden>
        <Edit />
      </button>
      <Button aria-hidden>
        <Check />
      </Button>
      <button aria-label={label}>
        <Edit />
      </button>
      <button aria-label={`Close`}>
        <Edit />
      </button>
      <Button aria-labelledby={`plan-heading`}>
        <Check />
      </Button>
      <button aria-label={`Edit ${label}`}>
        <Edit />
      </button>
      <button aria-hidden={`true`}>
        <Edit />
      </button>
      <button>{`Close`}</button>
      <button>{`${label}`}</button>
      <button>
        <img alt="Open settings" src="icon.png" />
      </button>
      <button>
        <img alt={alt} src="icon.png" />
      </button>
      <button>
        <img alt={`Open settings`} src="icon.png" />
      </button>
      <button>
        <Edit aria-hidden="true" />
        <span>Close</span>
      </button>
      <button aria-label="">
        <span>Save</span>
      </button>
      <button>
        <svg>
          <title>Close</title>
          <path d="M0 0" />
        </svg>
      </button>
    </div>
  );
}
