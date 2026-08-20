import { Link } from '../lib/router'
import { IssueDetailContent } from '../components/IssueDetailContent'

export function IssueDetail({ identifier }: { identifier: string }) {
  return (
    <IssueDetailContent
      identifier={identifier}
      headerExtra={
        <Link to="/issues" className="back-link">
          ← The ledger
        </Link>
      }
    />
  )
}
