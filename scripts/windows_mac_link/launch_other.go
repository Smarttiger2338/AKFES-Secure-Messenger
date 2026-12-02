//go:build !windows

package main

import "errors"

func launchInstalled(string) error { return errors.New("the messenger launcher requires Windows") }
func showLaunchError(error)        {}
