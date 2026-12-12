// webcheck grants CI access to one encrypted web asset and compares its files to dist.
package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"filippo.io/age"
)

func seal(asset *os.File, recipient string, identities []age.Identity) error {
	header, err := age.ExtractHeader(asset)
	if err != nil {
		return err
	}
	key, err := age.DecryptHeader(header, identities...)
	if err != nil {
		return err
	}
	pub, err := age.ParseRecipients(strings.NewReader(recipient))
	if err != nil {
		return err
	}
	writer, err := age.Encrypt(os.Stdout, pub...)
	if err != nil {
		return err
	}
	if _, err = writer.Write(key); err != nil {
		return err
	}
	return writer.Close()
}

func compare(stream io.Reader, dist string) error {
	remaining := map[string][sha256.Size]byte{}
	err := filepath.WalkDir(dist, func(name string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		if !entry.Type().IsRegular() {
			return errors.New("non-regular build output")
		}
		data, err := os.ReadFile(name)
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(dist, name)
		if err != nil {
			return err
		}
		remaining["web/"+filepath.ToSlash(rel)] = sha256.Sum256(data)
		return nil
	})
	if err != nil {
		return err
	}
	if _, ok := remaining["web/index.html"]; !ok {
		return errors.New("build has no entry point")
	}
	total := len(remaining)
	gz, err := gzip.NewReader(stream)
	if err != nil {
		return err
	}
	defer gz.Close()
	archive := tar.NewReader(gz)
	for {
		member, err := archive.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
		if member.Typeflag == tar.TypeDir {
			continue
		}
		expected, ok := remaining[member.Name]
		if !ok || member.Typeflag != tar.TypeReg {
			return errors.New("unexpected or duplicate release file")
		}
		hash := sha256.New()
		if _, err = io.Copy(hash, archive); err != nil {
			return err
		}
		if !bytes.Equal(hash.Sum(nil), expected[:]) {
			return errors.New("release file content differs from build")
		}
		delete(remaining, member.Name)
	}
	if len(remaining) != 0 {
		return errors.New("release is missing build files")
	}
	// Drain the authenticated age stream and validate the gzip trailer.
	padding, err := io.ReadAll(io.LimitReader(gz, 1024*1024+1))
	if err != nil || len(padding) > 1024*1024 || len(bytes.Trim(padding, "\x00")) != 0 {
		return errors.New("invalid end of web archive")
	}
	fmt.Printf("Verified all %d web files against the source build.\n", total)
	return nil
}

func run(args []string) error {
	if len(args) < 3 {
		return errors.New("usage: seal ASSET CI_RECIPIENT or check ASSET SEALED_KEY DIST (identity on stdin)")
	}
	ids, err := age.ParseIdentities(os.Stdin)
	if err != nil {
		return err
	}
	asset, err := os.Open(args[1])
	if err != nil {
		return err
	}
	defer asset.Close()
	switch args[0] {
	case "seal":
		if len(args) == 3 {
			return seal(asset, args[2], ids)
		}
	case "check":
		if len(args) != 4 {
			break
		}
		grant, err := os.Open(args[2])
		if err != nil {
			return err
		}
		defer grant.Close()
		r, err := age.Decrypt(grant, ids...)
		if err != nil {
			return err
		}
		key, err := io.ReadAll(io.LimitReader(r, 17))
		if err != nil || len(key) != 16 {
			return errors.New("invalid release file key")
		}
		plain, err := age.Decrypt(asset, age.NewInjectedFileKeyIdentity(key))
		if err != nil {
			return err
		}
		return compare(plain, args[3])
	}
	return errors.New("invalid command arguments")
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
