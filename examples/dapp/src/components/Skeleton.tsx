// Placeholders shown while a community's history is being read.

const Line = ({ w, h }: { w: string; h?: number }) => <span className="sk-line" style={{ width: w, height: h }} />;

/** One placeholder post card. Widths vary so a list doesn't look like a grid. */
function CardSkeleton({ i }: { i: number }) {
  const title = ['72%', '58%', '84%', '64%'][i % 4];
  const snippet = ['92%', '80%', '88%', '70%'][i % 4];
  return (
    <div className="post-card skeleton" aria-hidden>
      <div className="row">
        <span className="sk-dot" />
        <Line w="96px" />
        <Line w="48px" />
      </div>
      <Line w={title} h={16} />
      <Line w={snippet} />
      <Line w="40%" />
      <Line w="90px" />
    </div>
  );
}

export function FeedSkeleton({ count = 4 }: { count?: number }) {
  return (
    <div className="feed-skeleton" role="status" aria-busy="true" aria-label="Loading posts">
      {Array.from({ length: count }, (_, i) => (
        <CardSkeleton key={i} i={i} />
      ))}
    </div>
  );
}

export function PostSkeleton() {
  return (
    <div className="post-full skeleton" role="status" aria-busy="true" aria-label="Loading post">
      <div className="row">
        <span className="sk-dot" />
        <Line w="120px" />
      </div>
      <Line w="60%" h={20} />
      <Line w="95%" />
      <Line w="88%" />
      <Line w="50%" />
    </div>
  );
}
