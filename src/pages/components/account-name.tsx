/**
 * An account's name on the Members and Users pages. On the viewer's own
 * row it links to the Profile page (#546): "(no name)" itself, or an Edit
 * link beside the name.
 */
export function AccountName({
  name,
  isViewer,
}: {
  name: string | null;
  isViewer: boolean;
}) {
  if (!isViewer) return <span safe>{name ?? "(no name)"}</span>;
  return (
    <>
      {name === null ? (
        <a href="/dashboard/account/profile" class="underline hover:no-underline">
          (no name)
        </a>
      ) : (
        <span safe>{name}</span>
      )}
      <span class="ml-2 text-xs font-normal text-gray-500 dark:text-gray-400">(you)</span>
      {name !== null && (
        <a
          href="/dashboard/account/profile"
          class="ml-2 text-xs font-normal text-gray-600 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100 underline"
        >
          Edit
        </a>
      )}
    </>
  );
}
