import { Link } from '../lib/router'
import { IssueDetailContent } from '../components/IssueDetailContent'

export function IssueDetail({ identifier }: { identifier: string }) {
  return (
    <IssueDetailContent
      identifier={identifier}
      headerExtra={
        <Link to="/issues" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
          ← Back to issues
        </Link>
      }
    />
  )
}
