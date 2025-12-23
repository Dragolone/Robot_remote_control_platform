import Head from "next/head";

export default function Home() {
  return (
    <>
      <Head>
        <title>Robot Control Web</title>
      </Head>
      <main
        style={{
          minHeight: "100vh",
          display: "grid",
          placeItems: "center",
          fontFamily: "sans-serif"
        }}
      >
        <div>
          <h1>Web app skeleton</h1>
          <p>Replace this page with your UI.</p>
        </div>
      </main>
    </>
  );
}

